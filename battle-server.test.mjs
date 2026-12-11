import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

async function start(t, client, onLog = () => {}, history = null) {
  const logs = [];
  const server = battleServer({ client, history, logger: record => { logs.push(record); onLog(record); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = (route, body, { from = origin, type = 'application/json', raw = false } = {}) => fetch(origin + route, {
    method: 'POST', headers: { Origin: from, 'Content-Type': type }, body: raw ? body : JSON.stringify(body),
  });
  const post = (kind, from, route = '/api/battle') => send(route, { kind, prompt: '测试牌局 JSON' }, { from });
  return { origin, send, post, logs };
}

// Every received request has one start, zero or one inference call, and one terminal record.
function checkTraces(logs) {
  const groups = new Map();
  for (const record of logs) {
    assert.match(record.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(new Date(record.timestamp).toISOString(), record.timestamp);
    if (!groups.has(record.requestId)) groups.set(record.requestId, []);
    groups.get(record.requestId).push(record);
  }
  return Array.from(groups.values(), records => {
    const end = records.at(-1);
    const events = ['start'];
    if (end.modelCalled) events.push('model_call');
    if (end.modelCalled && end.outcome === 'success') events.push('model_output');
    assert.deepEqual(records.map(r => r.event), [...events, 'end']);
    assert.ok(records.every(r => r.route === end.route));
    assert.equal(records[0].modelCalled, false);
    if (end.modelCalled) {
      assert.equal(records[1].kind, end.kind);
      assert.equal(records[1].model, end.model);
      assert.equal(records[1].modelCalled, true);
    } else assert.equal(end.model, 'none');
    assert.ok(Number.isInteger(end.durationMs) && end.durationMs >= 0);
    return [end.route, end.kind, end.model, end.outcome, end.status, end.errorCategory];
  });
}

test('随机实战只接受对手决策和玩家点评，不请求预设场景', async t => {
  const calls = [];
  const replies = [
    { action: 'check', amount: 0, rationale: '无需跟注，过牌可以免费看牌。' },
    { comment: '跟注合理。', rationale: '对手下注较小。' },
  ].map(reply => JSON.stringify(reply));
  const { origin, post, logs } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing: true, identity: { email: 'private@example.invalid' } }),
    listModels: async () => [{ slug: 'default-model' }, { slug: 'gpt-6.2-astra' }],
    streamResponse: async opts => { calls.push(opts); return { text: replies[calls.length - 1] }; },
  });
  const html = await (await fetch(origin)).text();
  assert.match(html, /<meta name="battle-chatgpt-model" content="gpt-6.2-astra">/);
  assert.ok(!html.includes('private@example.invalid'));
  assert.equal((await post('preset')).status, 400);
  assert.deepEqual(await (await post('decision')).json(), { text: '{"action":"check","amount":0,"rationale":"无需跟注，过牌可以免费看牌。"}' });
  assert.equal((await post('decision', 'https://example.invalid')).status, 403);
  assert.equal((await post('other')).status, 400);
  assert.deepEqual(await (await post('coach')).json(), { text: '跟注合理。' });
  assert.equal(calls.length, 2);
  assert.match(calls[1].instructions, /action and sizing the player actually submitted/);
  assert.match(calls[1].instructions, /public state.*player's own hole cards/);
  assert.match(calls[1].instructions, /Do not use opponents' hole cards.*hindsight/);
  assert.match(calls[1].instructions, /concise plain-text sentences in Chinese/);
  assert.deepEqual(checkTraces(logs), [
    ['battle', 'unknown', 'none', 'error', 400, 'invalid_kind'],
    ['battle', 'decision', 'gpt-6.2-astra', 'success', 200, 'none'],
    ['battle', 'unknown', 'none', 'error', 403, 'invalid_origin_or_content_type'],
    ['battle', 'unknown', 'none', 'error', 400, 'invalid_kind'],
    ['battle', 'coach', 'gpt-6.2-astra', 'success', 200, 'none'],
  ]);
  assert.deepEqual(logs.filter(r => r.event === 'model_call').map(r => [r.instructions,r.prompt]), calls.map(c => [c.instructions,c.input[0].content]));
  assert.doesNotMatch(JSON.stringify(logs.filter(r => r.event !== 'model_call')), /测试牌局|instructions|prompt/);
  for (const call of calls) {
    assert.doesNotMatch(call.instructions, /\p{Script=Han}/u);
    assert.match(call.instructions, /rationale.*positions.*plausible ranges for both sides/);
    assert.match(call.instructions, /do not assign opponents exact hole cards/);
  }
  assert.deepEqual(logs.filter(r => r.event === 'model_output').map(r => r.output), replies);
  assert.doesNotMatch(JSON.stringify(logs.filter(r => r.event !== 'model_output')), /跟注合理/);
  assert.doesNotMatch(JSON.stringify(logs), /example\.invalid/);
  assert.equal(calls[0].model, 'gpt-6.2-astra');
  assert.deepEqual(calls[0].input, [{ role: 'user', content: '测试牌局 JSON' }]);
  assert.match(calls[0].instructions, /Decide using only/);
});

test('对战模型和参数只作用于当次请求，拒绝越权选择和未知参数', async t => {
  const calls = [];
  const { send } = await start(t, {
    getSession: async () => ({status:'connected',sharing:true}), listModels: async () => [{slug:'default'},{slug:'custom'}],
    streamResponse: async opts => { calls.push(opts); return {text:'{"action":"check","comment":"可以"}'}; }
  });
  const post = (kind,settings) => send('/api/battle',{kind,prompt:'test',settings});
  for (const kind of ['coach','decision']) assert.equal((await post(kind,{model:'custom',effort:'high',maxOutputTokens:1024})).status,200);
  assert.equal((await post('decision')).status,200);
  assert.deepEqual(calls.map(c => [c.model,c.effort,c.maxOutputTokens]),[['custom','high',1024],['custom','high',1024],['default',undefined,undefined]]);
  assert.equal((await post('coach',{model:'unlisted'})).status,403);
  for (const settings of [{effort:'invalid'},{maxOutputTokens:1},{extra:1},null]) assert.equal((await post('decision',settings)).status,400);
  assert.equal(calls.length,3);
});

test('模型回复格式错误时不把原文或依据回传给牌桌', async t => {
  let text;
  const { post, logs } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing: true }),
    listModels: async () => [{ slug: 'test-model' }],
    streamResponse: async () => ({ text }),
  });
  for (const [kind, raw] of [['coach', '仅供后台的依据'], ['coach', '{"rationale":"仅供后台"}'], ['decision', '{"action":"bet","amount":{"rationale":"仅供后台"}}']]) {
    text = raw;
    const response = await post(kind);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'ChatGPT 回复格式无效' });
    assert.equal(logs.filter(r => r.event === 'model_output').at(-1).output, raw);
  }
});

test('未授权不推理；同源主动登录后使用套餐实际可选模型，限额错误不泄露详情', async t => {
  let sharing = false, logins = 0;
  const { origin, post, logs } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing }),
    signIn: async () => { logins++; sharing = true; },
    listModels: async () => [{ slug: 'plan-model' }],
    streamResponse: async () => { throw Object.assign(Error('private upstream details'), { status: 429 }); },
  });
  assert.match(await (await fetch(origin)).text(), /<meta name="battle-chatgpt-model" content="">/);
  assert.equal((await post('decision')).status, 403);
  assert.equal((await post('', 'https://example.invalid', '/api/battle/login')).status, 403);
  assert.equal(logins, 0);
  assert.deepEqual(await (await post('', origin, '/api/battle/login')).json(), { model: 'plan-model', status: '' });
  assert.equal(logins, 1);
  const r = await post('decision');
  assert.equal(r.status, 429);
  assert.deepEqual(await r.json(), { error: 'ChatGPT 套餐用量已达上限或暂时限流' });
  assert.deepEqual(checkTraces(logs), [
    ['battle', 'decision', 'none', 'error', 403, 'connection_unavailable'],
    ['login', 'unknown', 'none', 'error', 403, 'invalid_origin_or_content_type'],
    ['login', 'unknown', 'none', 'success', 200, 'none'],
    ['battle', 'decision', 'other', 'error', 429, 'rate_limit'],
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private upstream|plan-model|example\.invalid/);
});

test('Host、路由、请求体验证及登录错误均记录且不泄露输入', async t => {
  const secret = 'private-canary';
  const { origin, logs } = await start(t, {
    signIn: async () => { throw Error(`https://example.invalid/authorize?token=${secret}`); },
  });
  const headers = { Origin: origin, 'Content-Type': 'application/json', Cookie: `session=${secret}`, Authorization: `Bearer ${secret}` };
  const url = origin + '/api/battle';
  const badHost = request(url + '/login', { method: 'POST', headers: { ...headers, Host: secret } });
  badHost.end();
  const [rejected] = await once(badHost, 'response');
  assert.equal(rejected.statusCode, 403);
  rejected.resume();
  for (const [suffix, method, body, expected] of [
    [`?token=${secret}`, 'POST', secret, 404], ['/login', 'GET', undefined, 404],
    ['', 'POST', secret, 400], ['', 'POST', JSON.stringify({ kind: secret }), 400],
    ['', 'POST', JSON.stringify({ kind: 'coach', prompt: { secret } }), 400],
    ['', 'POST', secret.repeat(6000), 413], ['/login', 'POST', '{}', 502],
  ]) {
    assert.equal((await fetch(url + suffix, { method, headers, body })).status, expected);
  }
  assert.deepEqual(checkTraces(logs), [
    ['login', 'unknown', 'none', 'error', 403, 'invalid_host'],
    ['battle', 'unknown', 'none', 'error', 404, 'invalid_route_or_method'],
    ['login', 'unknown', 'none', 'error', 404, 'invalid_route_or_method'],
    ['battle', 'unknown', 'none', 'error', 400, 'invalid_json'],
    ['battle', 'unknown', 'none', 'error', 400, 'invalid_kind'],
    ['battle', 'coach', 'none', 'error', 400, 'invalid_prompt'],
    ['battle', 'unknown', 'none', 'error', 413, 'body_too_large'],
    ['login', 'unknown', 'none', 'error', 502, 'upstream_error'],
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private-canary|https?:|\/api\/battle|authorize|Bearer|Cookie/i);
});

test('推理中断开后只记录一次终态，即使模型稍后失败', { timeout: 5000 }, async t => {
  let called, finishModel, closed;
  const started = new Promise(resolve => { called = resolve; });
  const waiting = new Promise((_, reject) => { finishModel = reject; });
  const terminal = new Promise(resolve => { closed = resolve; });
  const store = fakeHistory(), handId = randomUUID();
  const { origin, logs, send } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing: true }),
    listModels: async () => [{ slug: 'private-model' }],
    streamResponse: () => { called(); return waiting; },
  }, record => { if (record.event === 'end') closed(); }, store);
  const req = request(origin + '/api/battle', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' } });
  req.on('error', () => {}); // Expected socket hang-up from destroy().
  req.end(JSON.stringify({ kind: 'decision', prompt: 'private-prompt', handId, seq: 1, requestId: randomUUID() }));
  await started;
  req.destroy();
  await terminal;
  finishModel(Error('private-error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checkTraces(logs), [['battle', 'decision', 'other', 'abort', 499, 'client_abort']]);
  assert.equal(logs.find(r => r.event === 'model_call').prompt, 'private-prompt');
  assert.doesNotMatch(JSON.stringify(logs), /private-error|private-model/);
  assert.equal((await send('/api/history/get', { handId })).status, 404);
  assert.deepEqual(await (await send('/api/history/list', { page: 1 })).json(), { hands: [] });
});

// Storage boundary only: the HTTP server must select feedback, not the test double.
function fakeHistory() {
  const hands = new Map(), rows = [], calls = [];
  return {
    calls, rows,
    async saveHand(hand) { calls.push('save'); if (!hands.has(hand.handId)) hands.set(hand.handId, hand); },
    async saveFeedback(row) { calls.push('feedback'); if (!rows.some(r => r.requestId === row.requestId)) rows.push(row); },
    async listHands(page) {
      calls.push(['list', page]);
      return [...hands.values()].slice((page - 1) * 20, page * 20).map(({ handId, startedAt, endedAt, heroPos, net }) => ({ handId, startedAt, endedAt, heroPos, net }));
    },
    async getHand(id) { calls.push(['get', id]); return hands.has(id) ? { hand: hands.get(id), feedback: rows.filter(f => f.handId === id) } : null; },
    async getStats(period, timeZone) { calls.push(['stats', period, timeZone]); return { period, timeZone, rows: [] }; },
    async close() {},
  };
}

function walk() {
  const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
  const stacks = { utg: 100, hj: 100, co: 100, btn: 100, sb: 99.5, bb: 99 };
  const initial = { board: [], pot: 1.5, stacks };
  return {
    handId: randomUUID(), startedAt: '2026-12-08T12:00:00.000Z', endedAt: '2026-12-08T12:01:00.000Z',
    heroPos: 'hj', net: 0, blinds: { sb: 0.5, bb: 1 }, initial,
    seats: positions.map((pos, i) => ({ pos, startStack: 100, holeCards: [`${i + 2}s`, `${i + 2}c`] })),
    actions: positions.slice(0, -1).map((pos, i) => ({ ...initial, seq: i + 1, street: 'preflop', pos, action: 'fold', amount: 0, source: i === 1 ? '玩家' : '模型', requestId: randomUUID() })),
    board: [], pot: 1.5, winners: ['bb'], payouts: { bb: 1.5 }, reason: '其他人均已弃牌',
  };
}

const model = streamResponse => ({ getSession: async () => ({ status: 'connected', sharing: true }), listModels: async () => [{ slug: 'test' }], streamResponse });
const ref = (hand, seq) => ({ handId: hand.handId, seq, requestId: hand.actions[seq - 1].requestId });
const battle = (kind, reference) => ({ kind, prompt: 'test prompt', ...reference });

test('历史接口只接受同源 JSON POST；不完整结算或无效行动编号不访问存储或模型', async t => {
  const store = fakeHistory(), hand = walk();
  const { send, origin, logs } = await start(t, {}, undefined, store);
  const routes = { save: hand, list: { page: 1 }, get: { handId: hand.handId }, stats: { period: 'day', timeZone: 'UTC' },
    opportunities: { metric: 'vpip', period: 'day', timeZone: 'UTC', from: null, to: null, cursor: null },
    'drill-list': {}, 'drill-prompt': { handId: hand.handId, seq: 2 }, 'drill-reveal': { handId: hand.handId, seq: 2 },
    'notebook-list': { page: 1 }, ...Object.fromEntries(['add', 'remove', 'prompt', 'reveal'].map(op =>
      ['notebook-' + op, { handId: hand.handId, seq: 2 }])) };
  for (const [route, body] of Object.entries(routes)) {
    const path = '/api/history/' + route;
    assert.equal((await send(path, body, { from: 'https://example.invalid' })).status, 403, route);
    assert.equal((await send(path, body, { type: 'text/plain' })).status, 403, route);
    assert.equal((await fetch(origin + path)).status, 404, route);
    assert.equal((await send(path, '{', { raw: true })).status, 400, route);
  }
  for (const [route, body] of [
    ['list', { page: 0 }], ['get', { handId: 'invalid' }], ['stats', { period: 'minute', timeZone: 'UTC' }],
    ['stats', { period: 'day', timeZone: 'Not/A_Zone' }], ['save', { ...hand, endedAt: undefined }],
    ['save', { ...hand, winners: [] }], ['save', { ...hand, actions: [{ ...hand.actions[0], seq: 2 }] }],
  ]) assert.equal((await send('/api/history/' + route, body)).status, 400, route);
  const valid = ref(hand, 1);
  for (const invalid of [{ seq: 1 }, { ...valid, seq: 0 }, { ...valid, seq: 1.5 }, { ...valid, requestId: 'invalid' },
    { ...valid, handId: '11111111-1111-1111-8111-111111111111' }]) {
    assert.equal((await send('/api/battle', battle('decision', invalid))).status, 400);
  }
  assert.ok(!logs.some(r => r.event === 'model_call'));
  assert.deepEqual(store.calls, []);
  assert.deepEqual(await (await send('/api/history/stats', routes.stats)).json(), { period: 'day', timeZone: 'UTC', rows: [] });
  assert.deepEqual(store.calls, [['stats', 'day', 'UTC']]);
});

test('zero-action settlement is accepted only for preflop early finish', async t => {
  const store = fakeHistory(), early = { ...walk(), actions: [], reason: '提前弃牌，按当前牌力结算' };
  const { send } = await start(t, {}, undefined, store);
  for (const patch of [{ reason: '其他人均已弃牌' }, { reason: early.reason + ' ' }, { board: ['As', '2c', '3h'] }, { board: null }]) {
    assert.equal((await send('/api/history/save', { ...early, ...patch })).status, 400);
  }
  assert.deepEqual(store.calls, []);
  assert.deepEqual(await (await send('/api/history/save', early)).json(), { saved: true });
  assert.deepEqual((await (await send('/api/history/get', { handId: early.handId })).json()).hand, early);
});

test('notebook and drill routes validate exact inputs, dispatch to history only and distinguish missing decisions', async t => {
  const store = fakeHistory(), hand = walk(), key = { handId: hand.handId, seq: 2 };
  const { send, logs } = await start(t, {}, undefined, store);
  const post = (route, body) => send('/api/history/' + route, body);
  for (const page of [null, 0, 1.1, 100001, '1']) assert.equal((await post('notebook-list', { page })).status, 400);
  assert.equal((await post('notebook-list', { page: 1, seq: 1 })).status, 400);
  for (const invalid of [null, [], '', 0, { page: 1 }]) assert.equal((await post('drill-list', invalid)).status, 400);
  const drills = { scenarios: { bbVsBtn: [], facingThreeBet: [key], flopCBet: [] } };
  store.drillList = async () => drills;
  assert.deepEqual(await (await post('drill-list', {})).json(), drills);
  const list = { rows: [{ ...key, endedAt: hand.endedAt, heroPos: hand.heroPos, street: 'preflop' }], hasMore: false };
  store.notebookList = async page => { assert.equal(page, 2); return list; };
  assert.deepEqual(await (await post('notebook-list', { page: 2 })).json(), list);
  const prompt = { heroPos: 'hj', heroCards: ['3s', '3c'], blinds: hand.blinds, street: 'preflop', ...hand.initial,
    actions: [{ street: 'preflop', pos: 'utg', action: 'fold', amount: 0 }] };
  const reveal = { action: 'fold', amount: 0, comment: '', rationale: '' };
  for (const [op, method, result] of [
    ['notebook-add', 'notebookAdd', { ok: true }], ['notebook-remove', 'notebookRemove', { ok: true }],
    ['notebook-prompt', 'notebookPrompt', prompt], ['notebook-reveal', 'notebookReveal', reveal],
    ['drill-prompt', 'drillPrompt', prompt], ['drill-reveal', 'drillReveal', reveal],
  ]) {
    for (const invalid of [null, {}, { ...key, seq: '2' }, { ...key, seq: 0 }, { ...key, seq: 2049 },
      { ...key, seq: 1.1 }, { ...key, handId: 'not a uuid' }, { ...key, requestId: randomUUID() }]) {
      assert.equal((await post(op, invalid)).status, 400, op);
    }
    store[method] = async input => { assert.deepEqual(input, key); return result; };
    assert.deepEqual(await (await post(op, key)).json(), result);
    store[method] = async () => null;
    assert.equal((await post(op, key)).status, 404);
    store[method] = async () => { throw Error('private snapshot'); };
    const unavailable = await post(op, key);
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /private snapshot/);
  }
  assert.deepEqual(store.calls, []);
  assert.deepEqual(logs, []);
});

test('opportunities validates civil periods and cursor before storage, and forwards continuation pages', async t => {
  const path = '/api/history/opportunities';
  const base = { metric: 'vpip', period: 'day', timeZone: 'America/New_York', from: null, to: null, cursor: null };
  const cursor = { handId: randomUUID(), endedAt: '2024-02-29T23:59:59.999Z' };
  const row = { ...cursor, heroPos: 'btn', step: 3, street: 'preflop', action: 'call', hit: true };
  const store = fakeHistory();
  store.getOpportunities = async input => {
    store.calls.push(input);
    return input.cursor ? { rows: [row], nextCursor: null } : { rows: [], nextCursor: cursor };
  };
  const { send } = await start(t, {}, undefined, store);
  for (const invalid of [
    { metric: 'profitRate' }, { period: 'all' }, { timeZone: 'Not/A_Zone' }, { from: undefined }, { to: '2026-01-01' },
    { from: '2026-12-09', to: '2026-12-08' }, { from: '2025-02-29', to: '2025-02-29' },
    { from: '2024-02', to: '2024-03' }, { period: 'month', from: '2024-01', to: '2024-13' },
    { period: 'week', from: '2025-W01', to: '2025-W53' }, { period: 'week', from: '2025-W00', to: '2025-W01' },
    { period: 'year', from: '2024', to: '2025-01' }, { cursor: undefined }, { cursor: 'abc' },
    { cursor: { endedAt: cursor.endedAt } }, { cursor: { ...cursor, handId: 'not-a-uuid' } },
    { cursor: { ...cursor, endedAt: '2026-02-29T23:59:59.999Z' } }, { cursor: { ...cursor, endedAt: '2026-12-08' } },
  ]) assert.equal((await send(path, { ...base, ...invalid })).status, 400, JSON.stringify(invalid));
  assert.deepEqual(store.calls, []);
  for (const [period, from, to] of [['day', null, null], ['day', '2024-02-29', '2024-02-29'],
    ['week', '2020-W53', '2021-W01'], ['month', '2025-12', '2026-01'], ['year', '2024', '2026']]) {
    const input = { ...base, period, from, to };
    const first = await send(path, input);
    assert.equal(first.status, 200);
    const page = await first.json();
    assert.deepEqual(page, { rows: [], nextCursor: cursor });
    const next = { ...input, cursor: page.nextCursor };
    assert.deepEqual(await (await send(path, next)).json(), { rows: [row], nextCursor: null });
    assert.deepEqual(store.calls.slice(-2), [input, next]);
  }
  store.getOpportunities = async () => { throw Error('private database details'); };
  const unavailable = await send(path, base);
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private/);
});

test('只有结算快照可见；重送不重复，仅返回实际行动的请求，迟到的点评属于原手', { timeout: 8000 }, async t => {
  const store = fakeHistory(), hand = walk(), next = walk();
  const started = Promise.withResolvers(), coach = Promise.withResolvers();
  const { send } = await start(t, model(async ({ input }) => {
    const prompt = input[0].content;
    if (prompt === 'late') { started.resolve(); await coach.promise; }
    return { text: JSON.stringify(prompt === 'invalid' ? {} : { action: 'fold', comment: prompt, rationale: prompt + ' rationale' }) };
  }), undefined, store);
  t.after(() => coach.resolve());
  const inference = (kind, reference, prompt) => send('/api/battle', { ...battle(kind, reference), prompt });
  const list = async () => (await (await send('/api/history/list', { page: 1 })).json()).hands.map(h => h.handId);
  const get = h => send('/api/history/get', { handId: h.handId });
  const decision = ref(hand, 1), hero = ref(hand, 2);
  assert.equal((await inference('decision', { ...decision, requestId: randomUUID() }, 'invalid')).status, 502);
  // A well-formed model response is still not necessarily the one applied by the client.
  assert.equal((await inference('decision', { ...decision, requestId: randomUUID() }, 'unused')).status, 200);
  for (let retry = 0; retry < 2; retry++) {
    assert.deepEqual(await (await inference('decision', decision, 'selected')).json(), { text: '{"action":"fold","rationale":"selected rationale"}' });
  }
  assert.equal((await inference('decision', { ...ref(hand, 3), seq: 4 }, 'wrong step')).status, 200);
  assert.equal((await inference('coach', ref(hand, 4), 'wrong kind')).status, 200);
  const late = inference('coach', hero, 'late');
  await started.promise;
  assert.equal((await get(hand)).status, 404);
  assert.deepEqual(await list(), []);
  assert.ok(store.rows.some(r => r.requestId === decision.requestId && r.rationale === 'selected rationale'));
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await send('/api/history/save', hand)).status, 200);
  assert.deepEqual(await list(), [hand.handId]);
  const chosen = { ...decision, kind: 'decision', status: 'ok', comment: '', rationale: 'selected rationale' };
  assert.deepEqual(await (await get(hand)).json(), { hand, feedback: [chosen] });
  assert.equal((await inference('decision', ref(next, 1), 'next hand')).status, 200);
  coach.resolve();
  assert.deepEqual(await (await late).json(), { text: 'late' });
  assert.equal((await get(next)).status, 404);
  assert.deepEqual(await list(), [hand.handId]);
  assert.deepEqual(await (await get(hand)).json(), { hand, feedback: [chosen, { ...hero, kind: 'coach', status: 'ok', comment: 'late', rationale: 'late rationale' }] });
});

test('缺少数据库或反馈写入阻塞、失败都不阻止正常决策和点评', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers(), hand = walk();
  const failing = fakeHistory();
  let writes = 0;
  failing.saveFeedback = async () => { if (++writes === 1) await pending.promise; throw Error('private database details'); };
  failing.saveHand = async () => { throw Error('private database details'); };
  try {
    for (const store of [null, failing]) {
      const { send } = await start(t, model(async () => ({ text: '{"action":"fold","comment":"OK","rationale":"private"}' })), undefined, store);
      assert.deepEqual(await (await send('/api/battle', battle('decision', ref(hand, 1)))).json(), { text: '{"action":"fold","rationale":"private"}' });
      assert.deepEqual(await (await send('/api/battle', battle('coach', ref(hand, 2)))).json(), { text: 'OK' });
      const r = await send('/api/history/save', hand);
      assert.equal(r.status, 503);
      assert.doesNotMatch(await r.text(), /private/);
    }
    assert.equal(writes, 2);
  } finally { pending.resolve(); }
});
