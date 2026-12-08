import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createStatsAccumulator, handStats, packStats, unpackStats } from './battle-stats.mjs';

const require = createRequire(import.meta.url);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
const pageSize = 20;
const maxSeq = 2048;
const sweepInterval = 60 * 60 * 1000;

function poolOptions(config) {
  const { database, user, password, socketPath, port } = config;
  const host = config.host === 'localhost' ? '127.0.0.1' : config.host;
  if (!(host === '::1' || (isIP(host) === 4 && host.startsWith('127.')))) throw Error('History requires a loopback address');
  if (socketPath && !/^\/(?!\/)[^\0]+$/.test(socketPath)) throw Error('History requires an absolute local socket path');
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw Error('Invalid history database port');
  if (!database.trim() || !user.trim() || /^(?:mysql|sys|performance_schema|information_schema)$/i.test(database)) {
    throw Error('Configure a dedicated history database and account');
  }
  return { database, user, password, host, port: +port, socketPath: socketPath || undefined,
    serverPublicKey: !socketPath && config.keyPath ? readFileSync(config.keyPath, 'utf8') : undefined,
    charset: 'utf8mb4', flags: '-LOCAL_FILES', connectionLimit: 4, waitForConnections: false, connectTimeout: 1500 };
}

const handsDDL = `CREATE TABLE IF NOT EXISTS battle_history_hands (
  hand_id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
  started_at CHAR(24) CHARACTER SET ascii NOT NULL,
  ended_at CHAR(24) CHARACTER SET ascii NOT NULL,
  hero_pos VARCHAR(16) CHARACTER SET ascii NOT NULL, net DOUBLE NOT NULL,
  stats VARCHAR(128) CHARACTER SET ascii NOT NULL, snapshot MEDIUMTEXT NOT NULL, INDEX history_order (ended_at, hand_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
// Feedback can arrive on either side of settlement, so intentionally no FK.
const feedbackDDL = `CREATE TABLE IF NOT EXISTS battle_history_feedback (
  hand_id CHAR(36) CHARACTER SET ascii NOT NULL, seq INT UNSIGNED NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  kind VARCHAR(16) CHARACTER SET ascii NOT NULL, rationale TEXT NOT NULL,
  comment TEXT NOT NULL, status VARCHAR(32) CHARACTER SET ascii NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX feedback_order (hand_id, seq, request_id), INDEX orphan_age (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
const prune = `DELETE FROM battle_history_feedback
  WHERE created_at < CURRENT_TIMESTAMP - INTERVAL 1 DAY AND NOT EXISTS
    (SELECT 1 FROM battle_history_hands h WHERE h.hand_id = battle_history_feedback.hand_id)
  ORDER BY created_at LIMIT 256`;

async function deadline(work, timeout, cancel) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => { reject(Error('History database timed out')); cancel?.(); }, timeout);
    })]);
  } finally { clearTimeout(timer); }
}

// Only a duplicate key is success: never replace a settled hand (or first reply).
async function insert(conn, sql, values) {
  try { await conn.execute(sql, values); }
  catch (err) { if (err.code !== 'ER_DUP_ENTRY') throw err; }
}

function instant(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s) || !Number.isFinite(Date.parse(s))) {
    throw TypeError('Expected an ISO timestamp with timezone');
  }
  const iso = new Date(s).toISOString();
  if (iso.length !== 24) throw TypeError('Timestamp out of range');
  return iso;
}

// The store has no dependency on dotenv, MySQL option files or provider credentials.
// No driver load, DDL, network connection or timer until the first operation.
export function createHistoryStore(env = process.env) {
  if (!env.BATTLE_MYSQL_DATABASE) return null;
  const config = { database: env.BATTLE_MYSQL_DATABASE, host: env.BATTLE_MYSQL_HOST || '127.0.0.1',
    port: env.BATTLE_MYSQL_PORT || '3306', socketPath: env.BATTLE_MYSQL_SOCKET, user: env.BATTLE_MYSQL_USER || '',
    keyPath: env.BATTLE_MYSQL_SERVER_PUBLIC_KEY, password: env.BATTLE_MYSQL_PASSWORD || '' };
  let pool, setup, closed = false, nextSweep = 0;

  async function run(operation) {
    if (closed) throw Error('History store is closed');
    if (!pool) {
      const options = poolOptions(config);
      pool = require('mysql2/promise').createPool(options);
    }
    const conn = await pool.getConnection(); // No wait queue; handshake has its own timeout.
    let discarded = false;
    try {
      const work = async () => {
        // Limit server-side work too: disconnect alone need not cancel a metadata/row lock wait.
        await conn.execute('SET SESSION lock_wait_timeout=2, SESSION innodb_lock_wait_timeout=2, SESSION max_execution_time=2500');
        return operation(conn);
      };
      return await deadline(work(), 3000, () => { discarded = true; conn.destroy(); });
    } finally { if (!discarded) conn.release(); }
  }
  async function ready() {
    setup ??= run(async conn => {
      await conn.execute(handsDDL);
      await conn.execute(feedbackDDL);
    }).catch(err => { setup = undefined; throw err; });
    await setup;
    // Opportunistic and bounded: no background timer keeps the app or pool alive.
    if (Date.now() >= nextSweep) {
      nextSweep = Date.now() + sweepInterval;
      try {
        const [result] = await run(conn => conn.execute(prune));
        if (result.affectedRows === 256) nextSweep = 0; // Another batch on next access.
      } catch (err) { nextSweep = 0; throw err; }
    }
  }

  return {
    async saveHand(snapshot) {
      const { handId, startedAt, endedAt, heroPos, net } = snapshot;
      const start = instant(startedAt), end = instant(endedAt);
      if (!uuid(handId) || end < start || typeof heroPos !== 'string' || !/^[a-z][a-z0-9+_-]{0,15}$/.test(heroPos) || !Number.isFinite(net)) {
        throw TypeError('Invalid finished hand');
      }
      // Inference prompts, instructions and raw model output belong to the existing
      // logging path, not the replay database. Reject misplaced payloads at any depth.
      const json = JSON.stringify(snapshot, (key, value) => {
        if (/prompt|instruction|^(?:input|messages|output|raw(?:response|output)?|authorization|password|api[_-]?key)$/i.test(key)) {
          throw TypeError('Unexpected inference data in replay');
        }
        return value;
      });
      if (Buffer.byteLength(json) > 1024 * 1024) throw RangeError('Hand snapshot too large');
      await ready();
      await run(conn => insert(conn, `INSERT INTO battle_history_hands
        (hand_id, started_at, ended_at, hero_pos, net, stats, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [handId, start, end, heroPos, net, packStats(handStats(snapshot)), json]));
    },
    async saveFeedback({ handId, seq, requestId, kind, rationale = '', comment = '', status }) {
      if (!uuid(handId) || !uuid(requestId) || !Number.isInteger(seq) || seq < 1 || seq > maxSeq ||
          !['coach', 'decision'].includes(kind) || typeof status !== 'string' || !/^[\w-]{1,32}$/.test(status) ||
          [rationale, comment].some(s => typeof s !== 'string' || Buffer.byteLength(s) > 8192)) throw TypeError('Invalid feedback');
      await ready();
      await run(conn => insert(conn, `INSERT INTO battle_history_feedback
        (hand_id, seq, request_id, kind, rationale, comment, status) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [handId, seq, requestId, kind, rationale, comment, status]));
    },
    async listHands(page) {
      if (!Number.isSafeInteger(page) || page < 1) throw RangeError('Expected a 1-based page');
      await ready();
      const [rows] = await run(conn => conn.execute(`SELECT hand_id AS handId, started_at AS startedAt,
        ended_at AS endedAt, hero_pos AS heroPos, net, JSON_EXTRACT(snapshot, '$.pot') AS pot,
        JSON_EXTRACT(snapshot, '$.winners') AS winners, JSON_EXTRACT(snapshot, '$.seats') AS seats FROM battle_history_hands
        ORDER BY ended_at DESC, hand_id DESC LIMIT ${pageSize} OFFSET ?`, [String(BigInt(page - 1) * BigInt(pageSize))]));
      return rows.map(({ seats, ...row }) => ({ ...row, heroCards: seats.find(s => s.pos === row.heroPos).holeCards }));
    },
    async getStats(period, timeZone) {
      const stats = createStatsAccumulator(period, timeZone);
      await ready();
      return run(async conn => {
        await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
        try {
          let cursor = '';
          const batchSize = 64; // Legacy batches may contain full captures.
          for (;;) {
            const [rows] = await conn.execute(`SELECT hand_id, ended_at, net, stats,
              CASE WHEN LEFT(stats, 1) = '{' THEN snapshot END AS legacy_snapshot FROM battle_history_hands
              WHERE hand_id > ? ORDER BY hand_id LIMIT ${batchSize}`, [cursor]);
            for (const row of rows) {
              const counts = row.legacy_snapshot == null ? unpackStats(row.stats) : handStats(JSON.parse(row.legacy_snapshot));
              stats.addCounts(row.ended_at, row.net, counts);
            }
            if (rows.length < batchSize) break;
            cursor = rows.at(-1).hand_id;
          }
          await conn.commit();
        } catch (err) { await conn.rollback(); throw err; }
        return stats.result();
      });
    },
    async getHand(handId) {
      if (!uuid(handId)) throw TypeError('Invalid hand ID');
      await ready();
      return run(async conn => {
        const [[row]] = await conn.execute('SELECT snapshot FROM battle_history_hands WHERE hand_id = ?', [handId]);
        if (!row) return null;
        const [feedback] = await conn.execute(`SELECT hand_id AS handId, seq, request_id AS requestId, kind, rationale, comment, status
          FROM battle_history_feedback WHERE hand_id = ? ORDER BY seq, request_id LIMIT ${maxSeq}`, [handId]);
        return { hand: JSON.parse(row.snapshot), feedback };
      });
    },
    async close() {
      closed = true;
      if (pool) { const p = pool; pool = undefined; await deadline(p.end(), 3000); }
    },
  };
}
