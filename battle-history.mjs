import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { roundDDL, validRoundRecord } from './battle-arena-round.mjs';
import { isDeepStrictEqual } from 'node:util';
import { benchmarkDDL, validBenchmarkRecord } from './battle-benchmark-archive.mjs';
import { isIP } from 'node:net';
import { createStatsAccumulator, handOpportunities, handScenarios, handStats, metrics, packStats, periodKey, unpackStats } from './battle-stats.mjs';

const require = createRequire(import.meta.url);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
const pageSize = 20;
const pageResult = rows => ({ rows: rows.slice(0, pageSize), hasMore: rows.length > pageSize });
const maxSeq = 2048;
// V2 recorded neither VPIP nor PFR when hero resigned before acting. Only
// replay can distinguish that case from a genuine walk with the same counts.
const v2NoPreflopDecision = '2:0000';
const sweepInterval = 60 * 60 * 1000;
const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const boardSize = { preflop: 0, flop: 3, turn: 4, river: 5 };
export const isSequence = n => Number.isInteger(n) && n > 0 && n <= maxSeq;
export const validActionCount = h => Array.isArray(h.actions) && (isSequence(h.actions.length) ||
  (h.actions.length === 0 && h.reason === '提前弃牌，按当前牌力结算' && Array.isArray(h.board) && h.board.length === 0));
export const isNotebookRef = v => isHistoryId(v?.handId) && isSequence(v.seq) && Object.keys(v).length === 2;
export const isHistoryPage = page => Number.isInteger(page) && page >= 1 && page <= 100000;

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
// Settled hands are immutable. Keep only the decision key and list metadata here;
// in particular, coaching may still arrive after the decision was bookmarked.
const notebookDDL = `CREATE TABLE IF NOT EXISTS battle_history_notebook (
  hand_id CHAR(36) CHARACTER SET ascii NOT NULL, seq INT UNSIGNED NOT NULL,
  ended_at CHAR(24) CHARACTER SET ascii NOT NULL, hero_pos VARCHAR(16) CHARACTER SET ascii NOT NULL,
  street VARCHAR(16) CHARACTER SET ascii NOT NULL, PRIMARY KEY (hand_id, seq),
  INDEX notebook_order (ended_at, hand_id, seq)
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

export const isHistoryId = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const dateFormatter = timeZone => new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'iso8601',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const utc = dateFormatter('UTC');
const dayMs = 86400000;

// Interpret a civil key on a UTC calendar, not in the server's local zone.
// Round-tripping rejects normalized dates (Feb 30) and nonexistent ISO week 53.
function periodStart(period, key) {
  if (typeof key !== 'string' || !/^\d{4}(?:-(?:W?\d{2})(?:-\d{2})?)?$/.test(key)) return null;
  const date = new Date((period === 'week' ? `${key.slice(0, 4)}-01-04` :
    period === 'year' ? `${key}-01-01` : period === 'month' ? `${key}-01` : key) + 'T00:00:00Z');
  if (period === 'week') date.setUTCDate(4 - ((date.getUTCDay() + 6) % 7) + 7 * (Number(key.slice(6)) - 1));
  return Number.isFinite(+date) && periodKey(period, utc, date) === key ? date : null;
}

function opportunityWindow(input) {
  if (!metrics.includes(input?.metric) || !['day', 'week', 'month', 'year'].includes(input.period) ||
      typeof input.timeZone !== 'string' || !input.timeZone || input.timeZone.length > 100) return null;
  const { period, timeZone, from, to, cursor } = input;
  if (cursor !== null && !(isHistoryId(cursor?.handId) && Object.keys(cursor).length === 2 &&
      typeof cursor.endedAt === 'string' && cursor.endedAt.length === 24 && Number.isFinite(Date.parse(cursor.endedAt)) &&
      new Date(cursor.endedAt).toISOString() === cursor.endedAt)) return null;
  let formatter;
  try { formatter = dateFormatter(timeZone); } catch { return null; }
  if (from === null && to === null) return { formatter };
  const start = periodStart(period, from), end = periodStart(period, to);
  if (!start || !end || start > end) return null;
  if (period === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (period === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (period === 'week' ? 7 : 1));
  // Conservative index bounds cover every zone/DST offset. The shared periodKey
  // checks exact membership below, without requiring MySQL time-zone tables.
  const lower = new Date(+start - dayMs).toISOString(), upper = new Date(+end + dayMs).toISOString();
  return { formatter, lower: lower.length === 24 ? lower : null, upper: upper.length === 24 ? upper : null };
}
export const isOpportunityQuery = input => opportunityWindow(input) !== null;

function decisionPrompt(_, hand, target) {
  // Action captures are POST-action. Only the board on the target street
  // is already visible; the target's chips and action are the answer.
  const before = target.seq === 1 ? hand.initial : hand.actions[target.seq - 2];
  const { heroPos, blinds: { sb, bb } } = hand;
  return { heroPos, heroCards: hand.seats.find(s => s.pos === heroPos).holeCards,
    blinds: { sb, bb }, street: target.street, board: (target.board ?? hand.board).slice(0, boardSize[target.street]),
    pot: before.pot, stacks: Object.fromEntries(positions.map(pos => [pos, before.stacks[pos]])),
    actions: hand.actions.slice(0, target.seq - 1).map(({ street, pos, action, amount }) => ({ street, pos, action, amount })) };
}

async function decisionReveal(conn, hand, target) {
  const reveal = { action: target.action, amount: target.amount, comment: '', rationale: '' };
  if (!target.requestId) return reveal;
  const [[coach]] = await conn.execute(`SELECT request_id, hand_id, comment, rationale FROM battle_history_feedback
    WHERE request_id = ? AND hand_id = ? AND seq = ? AND kind = 'coach' AND status COLLATE ascii_bin = 'ok'`,
    [target.requestId, hand.handId, target.seq]);
  // UUID columns can have a case-insensitive collation. Use the indexed
  // lookup above, then require the literal IDs the capture accepted.
  if (coach?.request_id === target.requestId && coach.hand_id === hand.handId) {
    reveal.comment = coach.comment;
    reveal.rationale = coach.rationale;
  }
  return reveal;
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
      await conn.execute(notebookDDL);
      await conn.execute(benchmarkDDL);
      await conn.execute(roundDDL);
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

  // A pause/early finish can contain unawarded pots. Keep these snapshots
  // separate from settled hands. A later settled record always wins on lookup.
  async function unfinishedSnapshots(conn, runId) {
    let [[row]] = await conn.execute(`SELECT detail->'$.current' AS hands FROM battle_benchmark_records
      WHERE run_id=? AND kind='finish' AND seq=0`, [runId]);
    if (!row) [[row]] = await conn.execute(`SELECT detail->'$.current' AS hands FROM battle_benchmark_records
      WHERE run_id=? AND kind='pause' ORDER BY seq DESC LIMIT 1`, [runId]);
    const current = row?.hands;
    return Array.isArray(current) ? current : current ? [current] : [];
  }
  const handNumber = h => (h.block-1)*h.seats.length+h.rotation;

  async function withHeroDecision(ref, bookmarked, operation) {
    if (!isNotebookRef(ref)) throw TypeError('Invalid notebook reference');
    const { handId, seq } = ref;
    await ready();
    return run(async conn => {
      const [[row]] = await conn.execute(`SELECT h.snapshot, h.ended_at FROM battle_history_hands h
        ${bookmarked ? 'JOIN battle_history_notebook n ON n.hand_id = h.hand_id AND n.seq = ?' : ''}
        WHERE h.hand_id = ?`, bookmarked ? [seq, handId] : [handId]);
      if (!row) return null;
      const hand = JSON.parse(row.snapshot), target = hand.actions[seq - 1];
      if (target?.seq !== seq || target.pos !== hand.heroPos || !Object.hasOwn(boardSize, target.street)) return null;
      return operation(conn, hand, target, row.ended_at);
    });
  }

  return {
    async notebookAdd(ref) {
      return withHeroDecision(ref, false, async (conn, hand, target, endedAt) => {
        await insert(conn, `INSERT INTO battle_history_notebook (hand_id, seq, ended_at, hero_pos, street)
          VALUES (?, ?, ?, ?, ?)`, [hand.handId, target.seq, endedAt, hand.heroPos, target.street]);
        return { ok: true };
      });
    },
    async notebookRemove(ref) {
      return withHeroDecision(ref, false, async conn => {
        await conn.execute('DELETE FROM battle_history_notebook WHERE hand_id = ? AND seq = ?', [ref.handId, ref.seq]);
        return { ok: true };
      });
    },
    async notebookList(page) {
      if (!isHistoryPage(page)) throw RangeError('Invalid notebook page');
      await ready();
      const [rows] = await run(conn => conn.execute(`SELECT hand_id AS handId, seq, ended_at AS endedAt,
        hero_pos AS heroPos, street FROM battle_history_notebook ORDER BY ended_at DESC, hand_id DESC, seq DESC
        LIMIT ${pageSize + 1} OFFSET ?`, [String((page - 1) * pageSize)]));
      return pageResult(rows);
    },
    notebookPrompt: ref => withHeroDecision(ref, true, decisionPrompt),
    notebookReveal: ref => withHeroDecision(ref, true, decisionReveal),
    drillPrompt: ref => withHeroDecision(ref, false, decisionPrompt),
    drillReveal: ref => withHeroDecision(ref, false, decisionReveal),
    async drillList() {
      await ready();
      return run(async conn => {
        const scenarios = { bbVsBtn: [], facingThreeBet: [], flopCBet: [] };
        // Pin the newest immutable hands once, but never buffer all 100 snapshots.
        const [keys] = await conn.execute(`SELECT hand_id FROM battle_history_hands
          ORDER BY ended_at DESC, hand_id DESC LIMIT 100`);
        const batchSize = 10;
        for (let i = 0; i < keys.length; i += batchSize) {
          const ids = keys.slice(i, i + batchSize).map(row => row.hand_id);
          const [rows] = await conn.execute(`SELECT hand_id, snapshot FROM battle_history_hands
            WHERE hand_id IN (${ids.map(() => '?').join(',')}) ORDER BY ended_at DESC, hand_id DESC`, ids);
          for (const { hand_id: handId, snapshot } of rows) {
            for (const [key, seq] of Object.entries(handScenarios(JSON.parse(snapshot)))) scenarios[key].push({ handId, seq });
          }
        }
        return { scenarios };
      });
    },
    async saveRound(record) {
      if (!validRoundRecord(record)) throw TypeError('Invalid round event');
      await ready();
      return run(async conn => {
        try { await conn.execute('INSERT INTO battle_arena_round_events(round_id,seq,recorded_at,detail) VALUES(?,?,?,?)',
          [record.roundId,record.seq,record.at,JSON.stringify(record)]); }
        catch (err) {
          if (err.code !== 'ER_DUP_ENTRY') throw err;
          const [[row]] = await conn.execute('SELECT detail FROM battle_arena_round_events WHERE round_id=? AND seq=?',[record.roundId,record.seq]);
          if (!isDeepStrictEqual(row.detail,record)) throw Error('Conflicting round event');
        }
      });
    },
    async listRounds(page) {
      if (!isHistoryPage(page)) throw TypeError('Invalid round page');
      await ready();
      return run(async conn => {
        const [rows] = await conn.execute(`SELECT e.detail FROM battle_arena_round_events e JOIN
          (SELECT round_id,MAX(seq) AS seq FROM battle_arena_round_events GROUP BY round_id) latest USING(round_id,seq)
          ORDER BY recorded_at DESC,round_id LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
        return { rows: rows.slice(0,pageSize).map(row => row.detail), hasMore: rows.length > pageSize };
      });
    },
    async saveBenchmarkRecord(record) {
      if (!validBenchmarkRecord(record)) throw TypeError('Invalid benchmark record');
      await ready();
      await run(conn => insert(conn, `INSERT INTO battle_benchmark_records
        (run_id, kind, seq, recorded_at, detail) VALUES (?, ?, ?, ?, ?)`,
        [record.runId, record.kind, record.seq, instant(record.at), JSON.stringify(record.detail)]));
    },
    async listBenchmarkRuns(page) {
      if (!isHistoryPage(page)) throw RangeError('Invalid benchmark page');
      await ready();
      const [rows] = await run(conn => conn.execute(`SELECT s.run_id AS runId, s.recorded_at AS startedAt,
        s.detail AS config, COALESCE(f.detail->>'$.status', p.detail->>'$.status') AS lastStatus,
        COALESCE(f.detail->'$.scores', p.detail->'$.scores') AS scores,
        COALESCE(f.detail->'$.discarded', p.detail->'$.discarded') AS discarded,
        (SELECT COUNT(*) FROM battle_benchmark_records h WHERE h.run_id=s.run_id AND h.kind='hand') AS settled
        FROM battle_benchmark_records s
        LEFT JOIN battle_benchmark_records f ON f.run_id=s.run_id AND f.kind='finish' AND f.seq=0
        LEFT JOIN battle_benchmark_records p ON f.run_id IS NULL AND p.run_id=s.run_id AND p.kind='pause' AND p.seq=(
          SELECT MAX(x.seq) FROM battle_benchmark_records x WHERE x.run_id=s.run_id AND x.kind='pause')
        WHERE s.kind='start' ORDER BY s.recorded_at DESC, s.run_id DESC LIMIT ${pageSize+1} OFFSET ?`, [String((page-1)*pageSize)]));
      // Keep the legacy response shape when the selected snapshot has no discards.
      for (const row of rows) if (row.discarded === null) delete row.discarded;
      return pageResult(rows);
    },
    async listBenchmarkHands(runId, page) {
      if (!isHistoryId(runId) || !isHistoryPage(page)) throw RangeError('Invalid benchmark hand list');
      await ready();
      return run(async conn => {
        const [rows] = await conn.execute(`SELECT seq, recorded_at AS at, detail->'$.block' AS block,
          detail->'$.rotation' AS rotation, detail->'$.board' AS board, JSON_LENGTH(detail,'$.actions') AS actionCount
          FROM battle_benchmark_records WHERE run_id=? AND kind='hand' ORDER BY seq LIMIT ${pageSize+1} OFFSET ?`,
          [runId,String((page-1)*pageSize)]);
        const pending = [];
        if (page === 1) {
          const snapshots = await unfinishedSnapshots(conn,runId);
          if (snapshots.length) {
            const ids = snapshots.map(handNumber);
            const [settled] = await conn.execute(`SELECT seq FROM battle_benchmark_records WHERE run_id=? AND kind='hand' AND seq IN (${ids.map(()=>'?').join(',')})`, [runId,...ids]);
            for (const h of snapshots) if (!settled.some(r => r.seq === handNumber(h))) pending.push({seq:handNumber(h),block:h.block,rotation:h.rotation,board:h.board,actionCount:h.actions.length});
          }
        }
        return { ...pageResult(rows), pending };
      });
    },
    async getBenchmarkHand(runId, seq) {
      if (!isHistoryId(runId) || !Number.isInteger(seq) || seq < 1 || seq > 6000) throw RangeError('Invalid benchmark hand');
      await ready();
      return run(async conn => {
        const [[row]] = await conn.execute(`SELECT detail FROM battle_benchmark_records WHERE run_id=? AND kind='hand' AND seq=?`, [runId,seq]);
        return row?.detail ?? (await unfinishedSnapshots(conn,runId)).find(h => handNumber(h) === seq) ?? null;
      });
    },
    async saveHand(snapshot) {
      const { handId, startedAt, endedAt, heroPos, net } = snapshot;
      const start = instant(startedAt), end = instant(endedAt);
      if (!uuid(handId) || !validActionCount(snapshot) || end < start || typeof heroPos !== 'string' || !/^[a-z][a-z0-9+_-]{0,15}$/.test(heroPos) || !Number.isFinite(net)) {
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
      if (!uuid(handId) || !uuid(requestId) || !isSequence(seq) ||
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
              CASE WHEN LEFT(stats, 1) = '{' OR stats LIKE ? THEN snapshot END AS legacy_snapshot FROM battle_history_hands
              WHERE hand_id > ? ORDER BY hand_id LIMIT ${batchSize}`, [v2NoPreflopDecision + '%', cursor]);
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
    async getOpportunities(input) {
      const window = opportunityWindow(input);
      if (!window) throw TypeError('Invalid opportunity query');
      const { metric, period, from, to, cursor } = input;
      const filters = [], params = [];
      if (window.lower) { filters.push('ended_at >= ?'); params.push(window.lower); }
      if (window.upper) { filters.push('ended_at < ?'); params.push(window.upper); }
      if (cursor) {
        filters.push('(ended_at < ? OR (ended_at = ? AND hand_id < ?))');
        params.push(cursor.endedAt, cursor.endedAt, cursor.handId);
      }
      await ready();
      return run(async conn => {
        // One extra metadata key detects EOF. Never load the lookahead snapshot,
        // nor a snapshot outside the selected periods or with a known zero count.
        const [page] = await conn.execute(`SELECT hand_id AS handId, ended_at AS endedAt, stats FROM battle_history_hands
          ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
          ORDER BY ended_at DESC, hand_id DESC LIMIT ${pageSize + 1}`, params);
        let nextCursor = null;
        if (page.length > pageSize) {
          page.pop();
          const { endedAt, handId } = page.at(-1);
          nextCursor = { endedAt, handId }; // Last examined hand, even if the entire page misses.
        }
        const ids = page.filter(({ endedAt, stats }) => {
          if (from !== null) {
            const key = periodKey(period, window.formatter, new Date(endedAt));
            if (key < from || key > to) return false;
          }
          return stats.startsWith('{') ||
            ((metric === 'vpip' || metric === 'pfr') && stats.startsWith(v2NoPreflopDecision)) ||
            unpackStats(stats)[metric].opportunities > 0;
        }).map(h => h.handId);
        const rows = [];
        if (ids.length) {
          const [hands] = await conn.execute(`SELECT hand_id AS handId, ended_at AS endedAt, hero_pos AS heroPos, snapshot
            FROM battle_history_hands WHERE hand_id IN (${ids.map(() => '?').join(',')}) ORDER BY ended_at DESC, hand_id DESC`, ids);
          for (const { handId, endedAt, heroPos, snapshot } of hands) {
            for (const { step, street, action, hit } of handOpportunities(JSON.parse(snapshot), metric)) {
              rows.push({ handId, endedAt, heroPos, step, street, action, hit });
            }
          }
        }
        return { rows, nextCursor };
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
