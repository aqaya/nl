import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import cloud from './wechat/cloudfunctions/poker/history.js';
import { createStatsAccumulator, handOpportunities, metrics } from './battle-stats.mjs';

// Model the server SDK, including atomic unique-key adds, projection, explicit
// ordering, result limits, and a fresh client sharing only durable collections.
class Op {
  constructor(test) { this.test = test; }
  and(other) { return new Op(x => this.test(x) && other.test(x)); }
}
class DB {
  constructor(tables = new Map()) { this.tables = tables; }
  command = { gt: k => new Op(x => x > k), gte: k => new Op(x => x >= k), lt: k => new Op(x => x < k), in: a => new Op(x => a.includes(x)) };
  collection(name) {
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    const table = this.tables.get(name), db = this;
    return {
      add: async ({ data }) => {
        assert.ok(data.owner && data._id);
        assert.ok(Buffer.byteLength(JSON.stringify(data)) < 32768, 'oversized cloud document');
        if (this.fail === name) throw Error('injected storage failure');
        if (table.has(data._id)) throw Error('duplicate key');
        table.set(data._id, structuredClone(data));
      },
      where(filter) {
        assert.ok(typeof filter.owner === 'string' && filter.owner, 'unscoped query');
        const matches = () => [...table.values()].filter(row => Object.entries(filter).every(([k, v]) => v instanceof Op ? v.test(row[k]) : row[k] === v));
        let sort, projection, skip = 0, limit = 100;
        return {
          orderBy(k, dir) { sort = (a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (dir === 'asc' ? 1 : -1); return this; },
          field(f) { projection = f; return this; }, skip(n) { skip = n; return this; },
          limit(n) { assert.ok(n > 0 && n <= 100); limit = n; return this; },
          async get() {
            let data = matches();
            if (sort) data.sort(sort);
            data = data.slice(skip, skip + limit);
            if (projection) data = data.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => k === '_id' || projection[k])));
            if (name === 'poker_hands' && projection?.stats && db.afterStatsPage) {
              const after = db.afterStatsPage; delete db.afterStatsPage; await after();
            }
            return { data: structuredClone(data) };
          },
          async count() { return { total: matches().length }; },
          async remove() { for (const r of matches()) table.delete(r._id); },
        };
      },
    };
  }
}
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ended = '2021-01-04T04:59:59.999Z';
const stacks = { utg: 100, hj: 100, co: 100, btn: 100, sb: 99.5, bb: 99 };
function hand(n, endedAt = ended) {
  const cards = ['2s3s', '4s5s', '6s7s', '8s9s', 'TsJs', 'QsKs'];
  return { handId: id(n), startedAt: endedAt, endedAt, heroPos: 'bb', net: 3, pot: 6.5, board: ['Ah', '9d', '6c', 'Qh', '2h'],
    winners: ['bb'], payouts: { bb: 6.5 }, reason: 'showdown', blinds: { sb: 0.5, bb: 1, later: 'secret' },
    initial: { pot: 1.5, board: [], stacks }, seats: Object.keys(stacks).map((pos, i) => ({ pos, startStack: 100, holeCards: cards[i].match(/../g) })),
    actions: [['btn', 'raise', 3], ['sb', 'fold', 0], ['bb', 'call', 2]].map(([pos, action, amount], i) => ({ seq: i + 1, pos, action, amount,
      street: 'preflop', pot: [4.5, 4.5, 6.5][i], stacks: { ...stacks, btn: 97, bb: i === 2 ? 97 : 99, extra: 'secret' }, board: [], requestId: id(1000 + i) })) };
}
const run = (db, who) => (route, input) => cloud.history(db, who, route, input);
const feedback = (h, seq = 3) => ({ handId: h.handId, seq, requestId: h.actions[seq - 1].requestId,
  kind: 'coach', status: 'ok', comment: 'good call', rationale: 'private' });
const opp = { metric: 'wsd', period: 'week', timeZone: 'America/New_York', from: '2020-W53', to: '2020-W53', cursor: null };

test('CJS stats is generated from the deployed desktop source', () => {
  const src = readFileSync(new URL('./battle-stats.mjs', import.meta.url), 'utf8');
  const names = [...src.matchAll(/^export (?:function|const) (\w+)/gm)].map(m => m[1]);
  const actual = readFileSync(new URL('./wechat/cloudfunctions/poker/stats.js', import.meta.url), 'utf8');
  assert.equal(actual.slice(actual.indexOf('\n') + 1), src.replace(/^export /gm, '') + `\nmodule.exports = { ${names.join(', ')} };\n`);
});

test('same hand, request and decision IDs remain private across all routes; retries preserve first writes', async () => {
  const db = new DB(), a = run(db, 'alice'), b = run(db, 'bob');
  const h = hand(1), other = { ...hand(1), net: -9, heroPos: 'btn' }, ref = { handId: h.handId, seq: 3 };
  const f = feedback(h), villain = { ...feedback(h, 1), kind: 'decision', status: 'fallback' };
  await cloud.saveFeedback(db, 'alice', { ...f, owner: 'bob' }); // Before settlement.
  await cloud.saveFeedback(db, 'alice', { ...f, rationale: 'retry' });
  await cloud.saveFeedback(db, 'bob', { ...feedback(other, 1), comment: 'bob-only' });
  assert.deepEqual(await a('save', h), { saved: true });
  await assert.rejects(b('get', { ...ref, owner: 'alice' }), { status: 404 });
  assert.deepEqual(await b('save', other), { saved: true });
  await a('save', { ...h, net: 999 });
  await cloud.saveFeedback(db, 'alice', villain); // Late feedback, non-ok is visible in replay, never coaching.
  await cloud.saveFeedback(db, 'alice', { ...f, seq: 1, requestId: id(9000) });
  await cloud.saveFeedback(db, 'alice', { ...f, seq: 2, requestId: h.actions[1].requestId }); // wrong kind
  assert.deepEqual(await a('get', { handId: h.handId, owner: 'bob' }), { hand: h, feedback: [villain, f] });
  assert.equal((await b('get', ref)).feedback[0].comment, 'bob-only');
  assert.deepEqual((await a('list', { page: 1, owner: 'bob' })).hands, [{ handId: h.handId, startedAt: ended, endedAt: ended,
    heroPos: 'bb', net: 3, pot: 6.5, winners: ['bb'], heroCards: ['Qs', 'Ks'] }]);
  await assert.rejects(a('notebook-prompt', ref), { status: 404 });
  assert.deepEqual(await a('notebook-add', ref), { ok: true });
  assert.deepEqual(await a('notebook-add', ref), { ok: true });
  await assert.rejects(b('notebook-add', ref), { status: 404 }); // Bob's hero was BTN, not BB.
  assert.deepEqual(await b('notebook-list', { page: 1 }), { rows: [], hasMore: false });
  assert.deepEqual(await a('notebook-list', { page: 1 }), { rows: [{ ...ref, endedAt: ended, heroPos: 'bb', street: 'preflop' }], hasMore: false });
  const prompt = { heroPos: 'bb', heroCards: ['Qs', 'Ks'], blinds: { sb: 0.5, bb: 1 }, street: 'preflop', board: [], pot: 4.5,
    stacks: { ...stacks, btn: 97 }, actions: [{ street: 'preflop', pos: 'btn', action: 'raise', amount: 3 }, { street: 'preflop', pos: 'sb', action: 'fold', amount: 0 }] };
  const reveal = { action: 'call', amount: 2, comment: f.comment, rationale: f.rationale };
  for (const type of ['drill', 'notebook']) {
    assert.deepEqual(await a(type + '-prompt', ref), prompt);
    assert.deepEqual(await a(type + '-reveal', ref), reveal);
    await assert.rejects(b(type + '-reveal', ref), { status: 404 });
  }
  assert.deepEqual(await a('notebook-remove', ref), { ok: true });
  await assert.rejects(a('notebook-reveal', ref), { status: 404 });
  assert.deepEqual(await a('drill-reveal', ref), reveal);
  assert.deepEqual(await a('drill-list', {}), { scenarios: { bbVsBtn: [ref], facingThreeBet: [], flopCBet: [] } });
  assert.deepEqual(await b('drill-list', {}), { scenarios: { bbVsBtn: [], facingThreeBet: [], flopCBet: [] } });
  const blank = { action: 'raise', amount: 3, comment: '', rationale: '' };
  for (const patch of [{ status: 'OK' }, { kind: 'decision' }, { handId: id(99) }, { seq: 2 }]) {
    const separate = new DB(), act = run(separate, 'bob');
    await act('save', other);
    await cloud.saveFeedback(separate, 'bob', { ...feedback(other, 1), ...patch });
    assert.deepEqual(await act('drill-reveal', { ...ref, seq: 1 }), blank);
  }
});

test('chunk publication is atomic, restartable, byte-exact and isolated under conflicting writers', async () => {
  const db = new DB(), h = { ...hand(10), note: '𠀀中'.repeat(145000) };
  const ref = { handId: h.handId };
  db.fail = 'poker_hands';
  await assert.rejects(run(db, 'a')('save', h), { status: 503, message: '云端历史记录暂不可用' });
  assert.ok(db.tables.get('poker_chunks').size > 20);
  const restart = new DB(db.tables), a = run(restart, 'a'), b = run(restart, 'b');
  assert.deepEqual(await a('list', { page: 1 }), { hands: [] });
  await assert.rejects(a('get', ref), { status: 404 });
  const rival = { ...h, note: 'conflicting snapshot' };
  for (const result of await Promise.all([a('save', h), a('save', rival), b('save', h)])) assert.deepEqual(result, { saved: true });
  const saved = (await a('get', ref)).hand;
  assert.ok(saved.note === rival.note || saved.note === h.note);
  assert.deepEqual((await b('get', ref)).hand, h);
  await a('save', { ...h, note: 'retry' });
  assert.deepEqual((await a('get', ref)).hand, saved);
});

test('more than 100 hands: exact civil stats, sorted notebook/list/drills and stable opportunity continuations', async () => {
  const db = new DB(), a = run(db, 'a'), b = run(db, 'b'), hands = [];
  for (let i = 0; i < 105; i++) {
    const h = hand(i, i < 102 ? ended : i === 102 ? '2021-01-04T05:00:00.000Z' : '2021-05-01T12:00:00.000Z');
    h.net = i - 50;
    hands.unshift(h);
    await a('save', h);
    if (i < 22) await a('notebook-add', { handId: h.handId, seq: 3 });
  }
  const other = hand(999, '2026-01-01T00:00:00.000Z'); await b('save', other);
  const early = { ...hand(888, ended), board: [], reason: '提前弃牌，按当前牌力结算', actions: [] }; await b('save', early);
  for (const period of ['day', 'week', 'month', 'year']) {
    const acc = createStatsAccumulator(period, opp.timeZone);
    hands.forEach(h => acc.add(h));
    assert.deepEqual(await a('stats', { period, timeZone: opp.timeZone, owner: 'b' }), acc.result());
  }
  assert.deepEqual((await a('list', { page: 6 })).hands.map(h => h.handId), hands.slice(100).map(h => h.handId));
  assert.deepEqual((await a('drill-list', {})).scenarios.bbVsBtn, hands.slice(0, 100).map(({ handId }) => ({ handId, seq: 3 })));
  assert.equal((await a('notebook-list', { page: 1 })).hasMore, true);
  assert.deepEqual((await a('notebook-list', { page: 2 })).rows.map(h => h.handId), [id(1), id(0)]);
  for (const metric of metrics) {
    let cursor = null, collected = [], pages = 0;
    do {
      const r = await a('opportunities', { ...opp, metric, cursor });
      collected.push(...r.rows); cursor = r.nextCursor;
      assert.ok(++pages <= 6);
      if (pages === 1) assert.deepEqual(cursor, { endedAt: ended, handId: id(83) });
    } while (cursor);
    const expected = hands.filter(h => h.endedAt === ended).flatMap(h => handOpportunities(h, metric).map(s => ({ handId: h.handId, endedAt: ended, heroPos: h.heroPos, ...s })));
    assert.deepEqual(collected, expected, metric);
  }
  assert.deepEqual((await b('opportunities', { ...opp, metric: 'vpip' })).rows, [{ handId: early.handId, endedAt: ended, heroPos: 'bb', step: 1, street: 'preflop', action: 'resign', hit: false }]);
});

test('late feedback past a query page and same-key bookmark removals stay isolated', async () => {
  const db = new DB(), a = run(db, 'a'), b = run(db, 'b');
  const h = hand(31), first = { ...h.actions[2], seq: 1, amount: 4, action: 'raise' };
  h.actions = [first, { ...h.actions[1], seq: 2, pos: 'btn', action: 'call', amount: 4 },
    { ...first, seq: 3, street: 'flop', board: h.board, action: 'bet', requestId: id(1080) }];
  const ref = { handId: h.handId, seq: 3 };
  for (const act of [a, b]) {
    await act('save', h); await act('notebook-add', ref);
    assert.deepEqual(await act('notebook-reveal', ref), { action: 'bet', amount: 4, rationale: '', comment: '' });
  }
  const firstPrompt = await a('drill-prompt', { ...ref, seq: 1 });
  assert.deepEqual(firstPrompt.actions, []);
  assert.equal(firstPrompt.pot, h.initial.pot);
  assert.deepEqual(firstPrompt.stacks, stacks);
  assert.deepEqual((await a('notebook-prompt', ref)).board, h.board.slice(0, 3));
  for (let i = 0; i < 23; i++) await cloud.saveFeedback(db, 'b', { ...feedback(h), seq: 1, requestId: id(500 + i) });
  const f = feedback(h);
  await cloud.saveFeedback(db, 'b', f);
  await a('notebook-remove', ref);
  assert.deepEqual(await b('notebook-reveal', ref), { action: 'bet', amount: 4, rationale: f.rationale, comment: f.comment });
  assert.deepEqual(await b('get', ref), { hand: h, feedback: [f] });
  assert.deepEqual(await a('get', ref), { hand: h, feedback: [] });
});

test('stats retries an owner scan if an insertion landed behind its cursor', async () => {
  const db = new DB(), a = run(db, 'a');
  for (let i = 1; i <= 65; i++) await a('save', hand(i));
  db.afterStatsPage = () => a('save', hand(0));
  const stats = await a('stats', { period: 'year', timeZone: 'UTC' });
  assert.equal(stats.rows[0].hands, 66);
  assert.equal(stats.rows[0].wsd.opportunities, 66);
});

test('reject malformed input without database access or private inference data in storage', async () => {
  const db = new DB(), a = run(db, 'a'), h = hand(1);
  const bad = { status: 400, message: '历史牌局请求格式无效' };
  for (const patch of [{ handId: 'bad' }, { endedAt: '2026-02-30T00:00:00.000Z' }, { heroPos: 'x' }, { startedAt: '2026-02-10T00:00:00.000Z' },
    { net: NaN }, { board: ['AX'] }, { winners: [] }, { payouts: {} }, { seats: h.seats.slice(1) }, { actions: [] }, { actions: [null] },
    { actions: [{ ...h.actions[0], seq: 2 }] }, { actions: [{ ...h.actions[0], requestId: 3 }] }, { info: { rawResponse: 'secret' } }, { note: 'x'.repeat(1048576) }]) {
    await assert.rejects(a('save', { ...h, ...patch }), bad);
  }
  for (const [r, v] of [['drill-list', []], ['drill-list', null], ['notebook-list', { page: 1, user: 'a' }], ['get', { handId: {} }],
    ['notebook-prompt', { handId: id(2), seq: 2050 }], ['drill-reveal', { handId: id(2), seq: 1, requestId: id(4) }], ['list', { page: 100001 }],
    ['stats', { period: 'day', timeZone: 'Invalid/Zone' }], ['opportunities', { ...opp, cursor: undefined }], ['opportunities', { ...opp, from: '2025-W53' }],
    ['opportunities', { ...opp, period: 'day', from: '2025-02-29', to: '2025-03-01' }], ['other', { handId: id(2) }]]) await assert.rejects(a(r, v), bad);
  await assert.rejects(run(db, '')('get', { handId: h.handId, owner: 'a' }), bad);
  for (const patch of [{ seq: 0 }, { status: {} }, { rationale: 'x'.repeat(8193) }, { kind: 'bogus' }]) await assert.rejects(cloud.saveFeedback(db, 'a', { ...feedback(h), ...patch }));
  assert.equal(db.tables.size, 0);
});
