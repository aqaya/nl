import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { validBenchmarkRecord } from './battle-benchmark-archive.mjs';
import { createHistoryStore } from './battle-history.mjs';

const config = { BATTLE_MYSQL_DATABASE: 'battle_history_test', BATTLE_MYSQL_USER: 'root' };
const snapshot = () => ({ handId: randomUUID(), heroPos: 'bb', startedAt: '2026-12-08T12:00:00.000Z',
  endedAt: '2026-12-08T12:01:00.000Z', net: -1.5, blinds: { sb: 0.5, bb: 1 }, seats: [{ pos: 'bb', startStack: 100, holeCards: ['7s','2c'] }, { pos: 'sb', startStack: 100, holeCards: ['Ah','Qh'] }], pot: 3, winners: ['sb'], actions: [{ seq: 1, street: 'preflop', pos: 'bb', amount: 0, action: 'fold' }] });

test('disabled without explicit database; rejects unsafe addresses and malformed inputs before connecting', async () => {
  assert.equal(createHistoryStore({ BATTLE_MYSQL_USER: 'root' }), null);
  for (const host of ['db.internal', '192.168.1.1', '127.0.0.1.evil', '0.0.0.0', '[::]']) {
    const store = createHistoryStore({ ...config, BATTLE_MYSQL_HOST: host });
    await assert.rejects(store.listHands(1), /loopback/);
    await store.close();
  }
  for (const path of ['relative/mysql.sock', '//server/mysql.sock']) {
    const store = createHistoryStore({ ...config, BATTLE_MYSQL_SOCKET: path });
    await assert.rejects(store.listHands(1), /socket/);
  }
  const store = createHistoryStore(config);
  await assert.rejects(store.listHands(0), /page/);
  await assert.rejects(store.getHand('not an id'), /ID/);
  await assert.rejects(store.getOpportunities({ metric: 'unknown' }), /opportunity query/);
  await assert.rejects(store.saveHand({ ...snapshot(), actions: [{ systemPrompt: 'not for replay' }] }), /inference/);
  for (const patch of [{}, { board: [] }, { reason: '提前弃牌，按当前牌力结算' },
    { board: ['Ah'], reason: '提前弃牌，按当前牌力结算' }]) {
    await assert.rejects(store.saveHand({ ...snapshot(), actions: [], ...patch }), /Invalid finished hand/);
  }
  for (const method of ['notebookAdd', 'notebookRemove', 'notebookPrompt', 'notebookReveal', 'drillPrompt', 'drillReveal']) {
    await assert.rejects(store[method]({ handId: randomUUID(), seq: 2049 }), /reference/);
  }
  await assert.rejects(store.notebookList(0), /page/);
  await store.close(); // An unused store does not need the optional driver.
  await assert.rejects(store.listHands(1), /closed/);
});

test('评测快照：作废副号可省略，存在时必须非空、严格递增且与完整轮数合计不超过上限', () => {
  const scores = [0,1].map(participant => ({participant,hands:0,net:0,profitable:0,bb100:0,positions:{},liveHands:0,liveNet:0}));
  const base = {runId:randomUUID(),at:'2026-12-08T12:00:00.000Z'};
  for (const [kind,status] of [['pause','paused'],['finish','completed'],['finish','stopped']]) {
    const valid = extra => validBenchmarkRecord({...base,kind,seq:kind === 'pause' ? 2 : 0,
      detail:{status,blocks:0,requests:2,current:null,scores,...extra}});
    assert.ok(valid({}));
    assert.ok(valid({discarded:[1]}));
    assert.ok(valid({blocks:998,discarded:[1,1000]}));
    for (const discarded of [null,undefined,{},'1',[],[0],[-1],[1.5],['1'],[1001],[1,1],[3,2],Array(1)]) {
      assert.equal(valid({discarded}),false);
    }
    assert.equal(valid({blocks:999,discarded:[1,2]}),false);
    assert.equal(valid({discarded:[1],unknown:true}),false);
  }
});

// A test-owned TCP listener accepts but never sends a MySQL handshake. Never use
// the user's port, socket, credentials, database, or ~/.my.cnf for any test.
test('unavailable handshake returns in bounded time', { timeout: 5000 }, async t => {
  const server = createServer(socket => socket.resume());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const store = createHistoryStore({ ...config, BATTLE_MYSQL_PORT: String(server.address().port) });
  t.after(() => store.close());
  await assert.rejects(store.listHands(1), err => ['ETIMEDOUT', 'MODULE_NOT_FOUND'].includes(err.code));
});

test('socket-only disposable MySQL: replay, retries, pagination, orphan cleanup and timeout',
  { skip: process.env.BATTLE_HISTORY_TEST_MYSQL !== '1', timeout: 90000 }, async t => {
    const { createConnection } = await import('mysql2/promise');
    const dir = await mkdtemp(join(tmpdir(), 'battle-db-'));
    const socketPath = join(dir, 'mysql.sock');
    const args = ['--no-defaults', `--datadir=${dir}/data`, `--tmpdir=${dir}`, '--skip-networking', '--mysqlx=OFF'];
    let server, exited, db, store;
    t.after(async () => {
      try { await store?.close(); } finally {
        db?.destroy();
        if (server) { server.kill('SIGTERM'); await exited; }
        await rm(dir, { recursive: true, force: true });
      }
    });
    await promisify(execFile)('mysqld', [...args, '--initialize-insecure'], { timeout: 30000 });
    server = spawn('mysqld', [...args, `--socket=${socketPath}`, `--pid-file=${dir}/mysql.pid`], { stdio: ['ignore', 'ignore', 'pipe'] });
    exited = once(server, 'exit');
    await new Promise((resolve, reject) => {
      let logs = '';
      const timer = setTimeout(() => reject(Error('Private test server did not start')), 15000);
      server.stderr.on('data', chunk => {
        logs = (logs + chunk).slice(-8192);
        if (logs.includes('ready for connections')) { clearTimeout(timer); resolve(); }
      });
      exited.then(() => { clearTimeout(timer); reject(Error(logs)); }, reject);
    });
    db = await createConnection({ socketPath, user: 'root', connectTimeout: 1500 });
    const env = { ...config, BATTLE_MYSQL_SOCKET: socketPath };
    store = createHistoryStore(env);
    await assert.rejects(store.listHands(1), { code: 'ER_BAD_DB_ERROR' }); // Never provision a database in the store.
    await db.execute('CREATE DATABASE battle_history_test');
    await db.query("CREATE USER 'battle_test'@'localhost' IDENTIFIED BY 'isolated-test-only'");
    await db.query("GRANT CREATE, SELECT, INSERT, DELETE ON battle_history_test.* TO 'battle_test'@'localhost'");
    await db.changeUser({ user: 'root', database: config.BATTLE_MYSQL_DATABASE });
    await store.close();
    Object.assign(env, { BATTLE_MYSQL_USER: 'battle_test', BATTLE_MYSQL_PASSWORD: 'isolated-test-only' });
    store = createHistoryStore(env);
    const h = snapshot();
    await t.test('顺序对战轮次：手牌、补码、结束分别归档，重复投递不重算，按最新序号查询', async () => {
      const r = {roundId:randomUUID(),seq:0,at:h.startedAt,initial:100,hands:0,heroPos:null,stacks:Array(6).fill(100),added:Array(6).fill(0),event:{kind:'start'}};
      const hand = {...r,seq:1,hands:1,heroPos:'bb',stacks:[99,101,100,100,100,100],event:{kind:'hand',handId:h.handId}};
      const fund = {...hand,seq:2,stacks:[109,101,100,100,100,100],added:[10,0,0,0,0,0],event:{kind:'topup',player:0,amount:10}};
      const finish = {...fund,seq:3,event:{kind:'finish'}};
      for (const event of [r,hand,fund,finish,fund]) await store.saveRound(event);
      assert.deepEqual(await store.listRounds(1),{rows:[finish],hasMore:false});
      const [records] = await db.execute('SELECT detail FROM battle_arena_round_events WHERE round_id=? ORDER BY seq',[r.roundId]);
      assert.deepEqual(records.map(row => row.detail),[r,hand,fund,finish]);
      await assert.rejects(store.saveRound({...fund,event:{kind:'finish'}}),/Conflicting/);
      await assert.rejects(store.saveRound({...fund,stacks:r.stacks}),/Invalid round/);
      await assert.rejects(store.saveRound({...r,apiKey:'unexpected'}),/Invalid round/);
    });
    const record = {runId:randomUUID(),kind:'start',seq:0,at:h.startedAt,detail:{count:1,players:
      ['MiniMax-M3','MiniMax-M4'].map(model => ({name:model,provider:'minimax',model}))}};
    record.detail.players[1].options = {max_tokens:131072,effort:'high'}; // Old and configured seat shapes can coexist.
    await store.saveBenchmarkRecord(record);
    await store.saveBenchmarkRecord(record);
    await assert.rejects(store.saveBenchmarkRecord({...record,detail:{...record.detail,players:record.detail.players.map(p => ({...p,key:'never persist'}))}}), /Invalid benchmark record/);
    const [archived] = await db.execute('SELECT kind, seq, detail FROM battle_benchmark_records WHERE run_id=?',[record.runId]);
    assert.deepEqual(archived, [{kind:'start',seq:0,detail:record.detail}]);
    const detail = {block:1, rotation:1, board:[], actions:[{pos:'sb',street:'preflop',action:'fold',amount:0,requestedAmount:0,rationale:'牌力不足，弃牌。'}],
      seats:[{participant:0,pos:'sb',holeCards:['7s','2c'],contributed:0.5,net:-0.5},{participant:1,pos:'bb',holeCards:['Ah','Qh'],contributed:1,net:0.5}]};
    detail.actions[0].decisionBy = {participant:0,name:'MiniMax-M3',provider:'minimax',model:'MiniMax-M3',request:1,retries:0};
    for (const extra of [{participant:1},{key:'must not be archived'},{retries:4}]) {
      const action = {...detail.actions[0],decisionBy:{...detail.actions[0].decisionBy,...extra}};
      await assert.rejects(store.saveBenchmarkRecord({...record,kind:'hand',seq:1,detail:{...detail,actions:[action]}}),/Invalid benchmark record/);
    }
    await store.saveBenchmarkRecord({...record,kind:'hand',seq:1,detail});
    const stopped = {status:'stopped',blocks:0,requests:1,current:null,scores:detail.seats.map(({participant,net}) =>
      ({participant,hands:0,net:0,bb100:0,profitable:0,positions:{},liveHands:1,liveNet:net}))};
    const unfinished = {...detail, rotation:2, seats:detail.seats.map(s=>({...s,net:null})), actions:[]};
    await store.saveBenchmarkRecord({...record,kind:'pause',seq:2,detail:{...stopped,requests:2,status:'paused',current:unfinished}});
    assert.deepEqual((await store.listBenchmarkHands(record.runId,1)).pending,[{seq:2,block:1,rotation:2,board:[],actionCount:0}]);
    assert.deepEqual(await store.getBenchmarkHand(record.runId,2),unfinished);
    assert.equal((await store.listBenchmarkRuns(1)).rows[0].lastStatus,'paused');
    await store.saveBenchmarkRecord({...record,kind:'finish',detail:stopped});
    const [stored] = await db.execute("SELECT kind,detail FROM battle_benchmark_records WHERE run_id=? AND kind IN ('finish','hand') ORDER BY kind",[record.runId]);
    assert.deepEqual(stored,[{kind:'finish',detail:stopped},{kind:'hand',detail}]);
    assert.deepEqual(await store.listBenchmarkRuns(1), {rows:[{runId:record.runId,startedAt:record.at,config:record.detail,lastStatus:'stopped',scores:stopped.scores,settled:1}],hasMore:false});
    assert.deepEqual(await store.listBenchmarkHands(record.runId,1), {rows:[{seq:1,at:record.at,block:1,rotation:1,board:[],actionCount:1}],hasMore:false,pending:[]});
    assert.deepEqual(await store.getBenchmarkHand(record.runId,1), detail);
    assert.equal(await store.getBenchmarkHand(randomUUID(),1), null);
    const paged = {...record,runId:randomUUID(),detail:{...record.detail,count:11}};
    await store.saveBenchmarkRecord(paged);
    for (let seq=1; seq<=21; seq++) {
      if (seq<=19) await store.saveBenchmarkRecord({...record,runId:randomUUID()});
      const hand = {...detail,block:Math.ceil(seq/2),rotation:(seq-1)%2+1};
      if (seq === 21) {
        hand.initial = {pot:1.5,stacks:{sb:19.5,bb:99}};
        hand.seats = hand.seats.map((s,i) => { const startStack = i ? 100 : 20; return {...s,startStack,endStack:startStack+s.net}; });
        hand.actions = hand.actions.map(a => ({...a,...hand.initial}));
        for (const stacks of [{sb:19.5}, {sb:19.5,bb:99,key:'unexpected'}, {sb:19.5,bb:100}]) {
          await assert.rejects(store.saveBenchmarkRecord({...paged,kind:'hand',seq,detail:{...hand,actions:[{...hand.actions[0],stacks}]}}),/Invalid benchmark record/);
        }
      }
      await store.saveBenchmarkRecord({...paged,kind:'hand',seq,detail:hand});
      if (seq === 21) assert.deepEqual(await store.getBenchmarkHand(paged.runId,seq),hand);
    }
    const pages = await Promise.all([1,2].map(p=>store.listBenchmarkRuns(p)));
    assert.deepEqual(pages.map(p=>[p.rows.length,p.hasMore]),[[20,true],[1,false]]);
    assert.equal(new Set(pages.flatMap(p=>p.rows.map(r=>r.runId))).size,21);
    assert.deepEqual((await store.listBenchmarkHands(paged.runId,2)).rows.map(r=>r.seq),[21]);
    await t.test('作废副号来自结束快照或最新暂停快照，不删除已归档的换位手', async () => {
      const start = {...record,runId:randomUUID(),at:'2026-12-09T12:00:00.000Z',detail:{...record.detail,count:4}};
      const latest = async () => (await store.listBenchmarkRuns(1)).rows.find(r => r.runId === start.runId);
      await store.saveBenchmarkRecord(start);
      await store.saveBenchmarkRecord({...start,kind:'hand',seq:1,detail});
      const summary = (kind,requests,discarded) => store.saveBenchmarkRecord({...start,kind,seq:kind === 'pause' ? requests : 0,
        detail:{...stopped,status:kind === 'pause' ? 'paused' : 'stopped',requests,discarded}});
      await summary('pause',2,[1,2]);
      await summary('pause',1,[1]); // Late delivery must not replace the newer pause.
      assert.deepEqual((await latest()).discarded,[1,2]);
      await summary('finish',3,[1,2,3]);
      assert.deepEqual((await latest()).discarded,[1,2,3]);
      assert.equal((await latest()).settled,1);
      assert.deepEqual(await store.getBenchmarkHand(start.runId,1),detail);
    });
    const feedback = { handId: h.handId, seq: 1, requestId: randomUUID(), kind: 'coach',
      rationale: "一个包含 ' 的理由", comment: '弃牌合理', status: 'ok' };
    await store.saveFeedback(feedback);
    assert.equal(await store.getHand(h.handId), null);
    assert.deepEqual(await store.listHands(1), []);
    assert.deepEqual(await store.drillList(), { scenarios: { bbVsBtn: [], facingThreeBet: [], flopCBet: [] } });
    await store.saveHand(h);
    await store.saveHand({ ...h, net: 999 });
    await store.saveFeedback({ ...feedback, rationale: 'duplicate' });
    const late = { ...feedback, seq: 2, requestId: randomUUID(), kind: 'decision', comment: '' };
    await store.saveFeedback(late);
    assert.deepEqual(await store.getHand(h.handId), { hand: h, feedback: [feedback, late] });
    const other = [];
    for (let i = 0; i < 20; i++) {
      const hand = { ...snapshot(), endedAt: `2026-12-08T12:02:${String(i).padStart(2, '0')}.000Z` };
      await store.saveHand(hand);
      other.unshift(hand.handId);
    }
    assert.deepEqual((await store.listHands(1)).map(row => row.handId), other);
    const { actions, seats, blinds, ...summary } = h;
    summary.heroCards = ['7s', '2c'];
    for (const period of ['day', 'week', 'month', 'year']) {
      const { rows } = await store.getStats(period, 'Asia/Shanghai');
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].hands, rows[0].net, rows[0].bb100], [21, -31.5, -150]);
      assert.deepEqual(rows[0].vpip, { hits: 0, opportunities: 21, pct: 0 });
    }
    assert.deepEqual(await store.listHands(2), [summary]);
    assert.deepEqual(await store.listHands(3), []);

    const orphan = { ...feedback, handId: randomUUID(), requestId: randomUUID() };
    const fresh = { ...orphan, requestId: randomUUID() };
    await store.saveFeedback(orphan);
    await store.saveFeedback(fresh);
    await db.execute(`UPDATE battle_history_feedback SET created_at = CURRENT_TIMESTAMP - INTERVAL 2 DAY
      WHERE request_id IN (?, ?)`, [feedback.requestId, orphan.requestId]);
    await store.close();
    store = createHistoryStore(env);
    assert.deepEqual(await store.getHand(h.handId), { hand: h, feedback: [feedback, late] });
    const [orphans] = await db.execute('SELECT request_id FROM battle_history_feedback WHERE hand_id = ?', [orphan.handId]);
    assert.deepEqual(orphans, [{ request_id: fresh.requestId }]);

    // Static test-only administrative commands do not support the prepared protocol.
    await db.query('LOCK TABLES battle_history_hands WRITE');
    try { await assert.rejects(store.listHands(1), err => err.code === 'ER_LOCK_WAIT_TIMEOUT' || /timed out/.test(err.message)); }
    finally { await db.query('UNLOCK TABLES'); }
    assert.deepEqual(await store.listHands(2), [summary]);

    // Two copies of a blind-vs-blind split, one persisted by each writer.
    const board = ['Ac', 'Kc', 'Qc', 'Jc', 'Tc'];
    const hudHand = { ...snapshot(), heroPos: 'sb', net: 0, board, reason: 'showdown',
      startedAt: '2026-12-09T12:00:00.000Z', endedAt: '2026-12-09T12:01:00.000Z',
      winners: ['sb', 'bb'], pot: 62, payouts: { sb: 31, bb: 31 }, actions: [
        ['preflop', 'sb', 'raise', 3], ['preflop', 'bb', 'call', 2],
        ['flop', 'sb', 'bet', 3], ['flop', 'bb', 'call', 3],
        ['turn', 'sb', 'check'], ['turn', 'bb', 'bet', 5], ['turn', 'sb', 'raise', 15], ['turn', 'bb', 'call', 10],
        ['river', 'sb', 'check'], ['river', 'bb', 'bet', 10], ['river', 'sb', 'call', 10],
      ].map(([street, pos, action, amount = 0], i) => ({ seq: i + 1, street, pos, action, amount })) };
    const oldId = '00000000-0000-4000-8000-000000000001';
    hudHand.handId = '00000000-0000-4000-8000-000000000002';
    await store.saveHand(hudHand);
    await store.saveHand({ ...hudHand, handId: oldId });
    const [[packed]] = await db.execute('SELECT stats FROM battle_history_hands WHERE hand_id = ?', [hudHand.handId]);
    assert.match(packed.stats, /^3:/);
    assert.ok(packed.stats.length <= 128);
    const legacy = JSON.stringify({ decision: true, vpip: true, pfr: true, threeOpp: false, threeHit: false });
    await db.execute('UPDATE battle_history_hands SET stats = ? WHERE hand_id = ?', [legacy, oldId]);
    // The compact row must not need its snapshot at all for statistics.
    await db.execute("UPDATE battle_history_hands SET snapshot = '{}' WHERE hand_id = ?", [hudHand.handId]);
    const [r] = (await store.getStats('day', 'UTC')).rows;
    assert.equal(r.period, '2026-12-09');
    assert.equal(r.hands, 2);
    for (const key of ['vpip', 'pfr', 'steal', 'cBet', 'wtsd', 'wsd']) {
      assert.deepEqual(r[key], { hits: 2, opportunities: 2, pct: 100 }, key);
    }
    for (const key of ['foldToThreeBet', 'threeBet', 'foldToCBet']) {
      assert.deepEqual(r[key], { hits: 0, opportunities: 0, pct: null }, key);
    }
    assert.deepEqual(r.profitRate, { hits: 0, opportunities: 2, pct: 0 });
    assert.deepEqual(r.checkRaise, { hits: 2, opportunities: 4, pct: 50 });
    const [[old]] = await db.execute('SELECT stats FROM battle_history_hands WHERE hand_id = ?', [oldId]);
    assert.equal(old.stats, legacy);

    await db.execute('UPDATE battle_history_hands SET snapshot = ? WHERE hand_id = ?', [JSON.stringify(hudHand), hudHand.handId]);
    const endedAt = hudHand.endedAt;
    const zeroIds = [];
    for (let i = 0; i < 20; i++) {
      const handId = `ffffffff-0000-4000-8000-${String(i).padStart(12, '0')}`;
      await store.saveHand({ ...snapshot(), endedAt, handId });
      zeroIds.push(handId);
    }
    // Zero-opportunity snapshots must not be decoded. These tie with both the
    // packed and legacy multi-opportunity hands across the keyset boundary.
    await db.execute("UPDATE battle_history_hands SET snapshot = 'not JSON' WHERE hand_id LIKE 'ffffffff-0000-4000-8000-%'");
    const q = { metric: 'checkRaise', period: 'day', timeZone: 'Pacific/Kiritimati', from: '2026-12-10', to: '2026-12-10', cursor: null };
    const first = await store.getOpportunities(q);
    assert.deepEqual(first, { rows: [], nextCursor: { endedAt, handId: zeroIds[0] } });
    const next = await store.getOpportunities({ ...q, cursor: first.nextCursor });
    assert.deepEqual(next, { nextCursor: null, rows: [hudHand.handId, oldId].flatMap(handId => [
      { handId, endedAt, heroPos: 'sb', step: 7, street: 'turn', action: 'raise', hit: true },
      { handId, endedAt, heroPos: 'sb', step: 11, street: 'river', action: 'call', hit: false },
    ]) });
    const showdowns = await store.getOpportunities({ ...q, metric: 'wsd', from: null, to: null, cursor: first.nextCursor });
    assert.deepEqual(showdowns.rows, [hudHand.handId, oldId].map(handId => ({ handId, endedAt, heroPos: 'sb',
      step: 12, street: 'settlement', action: 'settlement', hit: true })));
    const outside = await store.getOpportunities({ ...q, timeZone: 'UTC', cursor: first.nextCursor });
    assert.deepEqual(outside, { rows: [], nextCursor: null });

    // Local midnight and the ISO week-year are different boundaries. Exercise
    // the indexed UTC envelope and inclusive civil keys for all four periods.
    const instants = ['2021-01-01T04:59:59.999Z', '2021-01-01T05:00:00.000Z',
      '2021-01-04T04:59:59.999Z', '2021-01-04T05:00:00.000Z'];
    for (const instant of instants) await store.saveHand({ ...hudHand, handId: randomUUID(), startedAt: instant, endedAt: instant });
    for (const [period, from, to, expected] of [
      ['day', '2021-01-01', '2021-01-03', [2, 1]], ['week', '2020-W53', '2020-W53', [2, 1, 0]],
      ['month', '2020-12', '2021-01', [3, 2, 1, 0]], ['year', '2020', '2020', [0]],
    ]) {
      const page = await store.getOpportunities({ ...q, metric: 'wsd', period, from, to, timeZone: 'America/New_York' });
      assert.deepEqual(page.rows.map(r => r.endedAt), expected.map(i => instants[i]), period);
      assert.equal(page.nextCursor, null);
    }
    await assert.rejects(store.getOpportunities({ ...q, cursor: { endedAt, handId: 'invalid' } }), /opportunity query/);

    await t.test('notebook uses settled hero decisions, pre-decision state and only accepted coaching', async () => {
      const hand = snapshot(), handId = hand.handId, heroPos = hand.heroPos;
      const ref = seq => ({ handId, seq });
      const stacks = { utg: 100, hj: 100, co: 100, btn: 100, sb: 99.5, bb: 99 };
      const flop = ['3c', '5d', '6s'], board = [...flop, 'Jh', 'Qd'];
      const initial = { pot: 1.5, board: [], stacks: { ...stacks, privateNote: 'spoiler' } };
      const afterCall = { ...stacks, bb: 97, sb: 97 };
      const step = (seq, pos, street, action, amount, state) => ({ seq, pos, street, action, amount,
        requestId: randomUUID(), privateNote: 'spoiler', ...state });
      Object.assign(hand, { initial, board, blinds: { ...hand.blinds, result: 'spoiler' }, actions: [
        step(1, heroPos, 'preflop', 'raise', 3, { pot: 3.5, board: [], stacks: { ...stacks, bb: 97 } }),
        step(2, 'sb', 'preflop', 'call', 2.5, { pot: 6, board: [], stacks: { ...afterCall, settlement: 'spoiler' } }),
        step(3, heroPos, 'flop', 'bet', 4, { pot: 10, board: flop, stacks: { ...afterCall, bb: 93 } }),
        step(4, 'sb', 'flop', 'call', 4, { pot: 14, board: flop, stacks: { ...afterCall, bb: 93, sb: 93 } }),
        step(5, heroPos, 'turn', 'check', 0, {}), // Legacy capture: use only the turn prefix of the final board.
      ] });
      const lateRef = { ...feedback, ...ref(3), requestId: hand.actions[2].requestId };
      await store.saveFeedback({ ...lateRef, requestId: randomUUID(), comment: 'unused retry' });
      assert.equal(await store.notebookAdd(ref(3)), null);
      await store.saveHand(hand);
      for (const seq of [2, 6]) for (const method of ['notebookAdd', 'notebookRemove', 'notebookPrompt', 'notebookReveal', 'drillPrompt', 'drillReveal']) {
        assert.equal(await store[method](ref(seq)), null, `${method} ${seq}`);
      }
      assert.equal(await store.notebookPrompt(ref(1)), null);
      for (const seq of [1, 3, 5, 3]) assert.deepEqual(await store.notebookAdd(ref(seq)), { ok: true });
      await store.close();
      store = createHistoryStore(env);
      assert.deepEqual(await store.notebookList(1), { rows: [5, 3, 1].map(seq => ({ ...ref(seq), endedAt: hand.endedAt,
        heroPos, street: hand.actions[seq - 1].street })), hasMore: false });
      const common = { heroPos, heroCards: ['7s', '2c'], blinds: { sb: 0.5, bb: 1 } };
      assert.deepEqual(await store.notebookPrompt(ref(1)), { ...common, street: 'preflop', board: [], pot: 1.5, stacks, actions: [] });
      const flopPrompt = { ...common, street: 'flop', board: flop, pot: 6, stacks: afterCall, actions: [
        { street: 'preflop', pos: heroPos, action: 'raise', amount: 3 }, { street: 'preflop', pos: 'sb', action: 'call', amount: 2.5 },
      ] };
      assert.deepEqual(await store.notebookPrompt(ref(3)), flopPrompt);
      assert.deepEqual((await store.notebookPrompt(ref(5))).board, board.slice(0, 4));
      const actual = { action: 'bet', amount: 4, comment: '', rationale: '' };
      assert.deepEqual(await store.notebookReveal(ref(3)), actual);
      await store.saveFeedback(lateRef);
      await store.saveFeedback({ ...lateRef, comment: 'duplicate' });
      assert.deepEqual(await store.notebookReveal(ref(3)), { ...actual, comment: feedback.comment, rationale: feedback.rationale });
      for (const mismatch of [{ kind: 'decision' }, { status: 'invalid_response' }, { seq: 1 }, { handId: randomUUID() }]) {
        const copy = { ...hand, handId: randomUUID(), actions: hand.actions.map(a => ({ ...a, requestId: randomUUID() })) };
        const key = { handId: copy.handId, seq: 3 };
        await store.saveFeedback({ ...lateRef, ...key, requestId: copy.actions[2].requestId, ...mismatch });
        await store.saveHand(copy);
        assert.deepEqual(await store.drillReveal(key), actual);
        await store.notebookAdd(key);
        assert.deepEqual(await store.notebookReveal(key), actual);
        await store.notebookRemove(key);
      }
      for (const seq of [1, 3, 3, 5]) assert.deepEqual(await store.notebookRemove(ref(seq)), { ok: true });
      assert.equal(await store.notebookReveal(ref(3)), null);
      assert.equal(await store.notebookPrompt(ref(3)), null);
      assert.deepEqual(await store.drillPrompt(ref(3)), flopPrompt);
      assert.deepEqual(await store.drillReveal(ref(3)), { ...actual, comment: feedback.comment, rationale: feedback.rationale });
      // Listing crosses a page without changing the order on a duplicate add.
      for (const id of [...other, h.handId, other.at(-1)]) await store.notebookAdd({ handId: id, seq: 1 });
      const page1 = await store.notebookList(1), page2 = await store.notebookList(2);
      assert.deepEqual(page1.rows.map(r => r.handId), other);
      assert.equal(page1.hasMore, true);
      assert.deepEqual(page2.rows.map(r => r.handId), [h.handId]);
      assert.equal(page2.hasMore, false);
      const early = { ...hand, handId: randomUUID(), actions: [], board: [], reason: '提前弃牌，按当前牌力结算' };
      await store.saveHand(early);
      assert.deepEqual((await store.getHand(early.handId)).hand, early);
      assert.equal(await store.notebookAdd({ handId: early.handId, seq: 1 }), null);
    });

    await t.test('drill list returns every matching decision from the newest 100 hands, including ties', async () => {
      const base = snapshot();
      base.seats.push({ pos: 'btn', startStack: 100, holeCards: ['As', 'Ks'] });
      const actions = [['btn', 'raise', 3], ['sb', 'fold', 0], ['bb', 'raise', 9], ['btn', 'call', 6], ['bb', 'check', 0]]
        .map(([pos, action, amount], i) => ({ seq: i + 1, street: i < 4 ? 'preflop' : 'flop', pos, action, amount }));
      const scenarios = { bbVsBtn: [], facingThreeBet: [], flopCBet: [] };
      for (let i = 0; i <= 100; i++) {
        const handId = `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`;
        const heroPos = ['bb', 'btn', 'sb'][i % 3];
        await store.saveHand({ ...base, handId, actions, heroPos, endedAt: '2026-12-10T00:00:00.000Z' });
        if (i === 0) continue; // Matching hand is just outside the 100-hand window.
        if (heroPos === 'bb') {
          scenarios.bbVsBtn.unshift({ handId, seq: 3 });
          scenarios.flopCBet.unshift({ handId, seq: 5 });
        } else if (heroPos === 'btn') scenarios.facingThreeBet.unshift({ handId, seq: 4 });
      }
      assert.deepEqual(await store.drillList(), { scenarios });
    });

    await t.test('JSON, v2 and v3 agree on preflop resignations without turning walks into decisions', async () => {
      const day = '2027-01-15', reason = '提前弃牌，按当前牌力结算';
      const hands = [], expectedTrace = [];
      const zero = '00'.repeat(10);
      const oldNoDecision = JSON.stringify({ decision: false, vpip: false, pfr: false, threeOpp: false, threeHit: false });
      async function fixture(format, moves, resigned, net, trace) {
        const endedAt = `${day}T00:00:0${hands.length}.000Z`;
        const actions = moves.map(([pos, action, amount], i) => ({ seq: i + 1, street: 'preflop', pos, action, amount }));
        const hand = { ...snapshot(), startedAt: endedAt, endedAt, actions, board: [], net,
          reason: resigned ? reason : '其他人都弃牌', winners: [net > 0 ? 'bb' : 'sb'] };
        await store.saveHand(hand);
        const [[{ stats }]] = await db.execute('SELECT stats FROM battle_history_hands WHERE hand_id = ?', [hand.handId]);
        if (format === 'v3') assert.equal(stats, resigned ? '3:0101' + '00'.repeat(8) : '3:' + zero);
        let stored = stats;
        if (format === 'json') stored = oldNoDecision;
        if (format === 'v2') stored = '2:' + (trace?.hit ? stats.slice(2) : zero);
        if (format !== 'v3') await db.execute('UPDATE battle_history_hands SET stats = ? WHERE hand_id = ?', [stored, hand.handId]);
        hands.push({ hand, stored });
        if (trace) expectedTrace.unshift({ handId: hand.handId, endedAt, heroPos: 'bb', street: 'preflop', ...trace });
        return hand;
      }
      const miss = step => ({ step, action: 'resign', hit: false });
      let v3Walk, v2Resign;
      for (const format of ['json', 'v2', 'v3']) {
        const resign = await fixture(format, [], true, -1, miss(1));
        const walk = await fixture(format, [['sb', 'fold', 0]], false, 0.5);
        if (format === 'v2') v2Resign = resign;
        if (format === 'v3') v3Walk = walk;
      }
      await fixture('v2', [['sb', 'raise', 3]], true, -1, miss(2));
      const v2Raise = await fixture('v2', [['sb', 'raise', 3], ['bb', 'raise', 9], ['sb', 'fold', 0]], false, 3,
        { step: 2, action: 'raise', hit: true });

      // Neither a current zero nor an unaffected v2 decision needs replay for aggregation.
      const setSnapshot = (hand, text) => db.execute('UPDATE battle_history_hands SET snapshot = ? WHERE hand_id = ?', [text, hand.handId]);
      await setSnapshot(v3Walk, 'not JSON');
      await setSnapshot(v2Raise, 'not JSON');
      const row = (await store.getStats('day', 'UTC')).rows.find(r => r.period === day);
      assert.deepEqual([row.hands, row.net], [8, 0.5]);
      await setSnapshot(v2Raise, JSON.stringify(v2Raise));
      const query = { period: 'day', timeZone: 'UTC', from: day, to: day, cursor: null };
      for (const metric of ['vpip', 'pfr']) {
        const { rows, nextCursor } = await store.getOpportunities({ ...query, metric });
        assert.equal(nextCursor, null);
        assert.deepEqual(rows, expectedTrace);
        assert.deepEqual(row[metric], { hits: rows.filter(r => r.hit).length, opportunities: rows.length, pct: 20 });
      }
      // V2 no-decision rows still have trustworthy zeros for every other metric.
      await setSnapshot(v2Resign, 'not JSON');
      assert.deepEqual(await store.getOpportunities({ ...query, metric: 'wtsd' }), { rows: [], nextCursor: null });
      const [persisted] = await db.execute('SELECT hand_id, stats FROM battle_history_hands WHERE ended_at LIKE ? ORDER BY ended_at', [day + '%']);
      assert.deepEqual(persisted, hands.map(({ hand, stored }) => ({ hand_id: hand.handId, stats: stored })));
    });
  });
