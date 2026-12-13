import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import backend from './wechat/cloudfunctions/poker/ai.js';

const { ai, modelOptions } = backend;
const owner = 'wx_owner_1';
const prompt = 'BTN open 2.5BB; BB holds AJs. Public situation only.';
const handId = randomUUID(), requestId = randomUUID();
const input = { kind: 'decision', prompt, handId, seq: 3, requestId };
const decision = { action: 'raise', amount: 9, rationale: 'AJs 有阻断价值，平跟也能保留更弱的同花牌。' };
const coach = { comment: '尺度合理。', rationale: '跟注可以保留对手诈唬。' };
const ops = 'poker_ai_ops', quotas = 'poker_ai_quota', feedback = 'poker_feedback';
const env = ['OPENAI_API_KEY', 'OPENAI_ENDPOINT', 'POKER_AI_DAILY_LIMIT', 'MINIMAX_API_KEY', 'BAILIAN_API_KEY', 'MINIMAX_ENDPOINT', 'BAILIAN_ENDPOINT'];

// Transaction callbacks serialize and stage their writes. Public feedback uses
// the actual history module's add/point-query contract, not a stubbed saveFeedback.
function database() {
  const rows = new Map();
  let lock = Promise.resolve();
  const db = { list: name => [...rows].filter(([key]) => key.startsWith(name + '/')).map(([, row]) => row) };
  const collection = (name, writes = rows) => ({
    doc(id) {
      const key = name + '/' + id;
      return {
        async get() {
          if (db.readFailure) throw Error('private database diagnosis');
          const row = writes.get(key) || rows.get(key);
          if (row === undefined && db.missingThrows) throw Error(`document with _id ${id} does not exist`);
          return { data: row ? structuredClone(row) : null };
        },
        async set({ data }) { assert.notEqual(writes, rows, 'quota and op creation must be transactional'); writes.set(key, structuredClone(data)); },
        async update({ data }) {
          if (db.updateFailure || !rows.has(key)) throw Error('private database diagnosis');
          rows.set(key, { ...rows.get(key), ...structuredClone(data) });
        },
      };
    },
    async add({ data }) {
      if (db.feedbackFailure || rows.has(name + '/' + data._id)) throw Error('private database diagnosis');
      rows.set(name + '/' + data._id, structuredClone(data));
    },
    where(filter) { return { limit() { return { async get() { return { data: db.list(name).filter(row => Object.entries(filter).every(([k,v]) => row[k] === v)) }; } }; } }; },
  });
  db.collection = name => collection(name);
  db.runTransaction = fn => {
    const job = lock.then(async () => {
      const writes = new Map();
      const result = await fn({ collection: name => collection(name, writes) });
      for (const [key, row] of writes) rows.set(key, row);
      return result;
    });
    lock = job.catch(() => {});
    return job;
  };
  return db;
}
const reply = text => Response.json({ content: [{ type: 'thinking', thinking: 'PRIVATE_THOUGHT' }, { type: 'text', text }], stop_reason: 'end_turn' });
function setup(t, responder = () => reply(JSON.stringify(decision))) {
  const saved = Object.fromEntries(env.map(k => [k, process.env[k]]));
  for (const k of env) delete process.env[k];
  t.after(() => { for (const [k,v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, { MINIMAX_API_KEY: 'private-mini-key', BAILIAN_API_KEY: 'private-bai-key', POKER_AI_DAILY_LIMIT: '5' });
  const fetch = t.mock.method(globalThis, 'fetch', responder);
  return { db: database(), fetch };
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code && !/private|secret|PRIVATE/.test(e.message));

test('catalog is safe, configured and fail-closed on bad quota or endpoint', t => {
  setup(t);
  let catalog = modelOptions();
  assert.deepEqual(catalog.default, { provider: 'minimax', model: 'MiniMax-M3.1-Flash' });
  assert.ok(catalog.options.every(o => Object.keys(o).sort().join() === 'model,provider'));
  assert.doesNotMatch(JSON.stringify(catalog), /https:|key|private/);
  process.env.MINIMAX_ENDPOINT = 'https://api.minimax.cn.evil.invalid';
  assert.equal(modelOptions().default.provider, 'bailian');
  delete process.env.BAILIAN_API_KEY;
  assert.deepEqual(modelOptions(), { options: [], default: null });
  delete process.env.MINIMAX_ENDPOINT;
  for (const v of ['NaN', '-2', '10001', '0', '', '1.5']) {
    process.env.POKER_AI_DAILY_LIMIT = v;
    assert.deepEqual(modelOptions(), { options: [], default: null });
  }
});

test('Astra is the configured default for all four cloud AI features', async t => {
  const { db, fetch } = setup(t);
  process.env.OPENAI_API_KEY = 'private-openai-key';
  assert.deepEqual(modelOptions().default, {provider:'openai', model:'gpt-6.3-astra'});
  for (const [kind, result] of [['decision',decision], ['coach',coach], ['range',{text:'AA'}], ['recommend',{text:'KK'}]]) {
    fetch.mock.mockImplementation((url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(opts.headers.Authorization, 'Bearer private-openai-key');
      assert.equal(opts.headers['x-api-key'], undefined);
      assert.equal(body.model, 'gpt-6.3-astra');
      assert.equal(body.messages[0].role, 'system');
      assert.deepEqual(body.messages[1], {role:'user', content:prompt});
      return Response.json({choices:[{finish_reason:'stop', message:{content:result.text || JSON.stringify(result)}}]});
    });
    const args = result.text ? {prompt} : input;
    assert.deepEqual(await ai(db, owner, {...args, kind, requestId:randomUUID()}), result);
  }
});

test('rejects untrusted selectors, transport fields, oversized prompts and bad refs before quota', async t => {
  const { db, fetch } = setup(t);
  for (const extra of [{ provider: '__proto__' }, { provider: ['minimax'] }, { model: 'MiniMax-M3' }, { provider: 'minimax', model: 'qwen3.7-plus' }])
    await rejects(ai(db, owner, { ...input, ...extra }), 'AI_MODEL');
  for (const extra of [{ url: 'http://localhost/' }, { apiKey: 'client' }, { owner: 'other' }, { max_tokens: 99999 },
    { kind: 'toString' }, { seq: 0 }, { seq: 2049 }, { requestId: '../bad' }, { handId: '' }, { seq: undefined }, { prompt: ' ' }, { prompt: '汉'.repeat(8193) }])
    await rejects(ai(db, owner, { ...input, ...extra }), 'AI_INPUT');
  await rejects(ai(db, '', input), 'AI_INPUT');
  process.env.MINIMAX_ENDPOINT = 'https://api.minimax.cn/anthropic/v1/messages?other=true';
  await rejects(ai(db, owner, { ...input, provider: 'minimax' }), 'AI_OFFLINE');
  assert.equal(fetch.mock.callCount(), 0); assert.equal(db.list(quotas).length, 0);
});

test('both vendors: fixed wire, public reply, correlated feedback only; replay without dispatch', async t => {
  const { db, fetch } = setup(t, (url, opts) => {
    const args = JSON.parse(opts.body), mini = args.model === 'MiniMax-M3';
    assert.equal(url, mini ? 'https://api.minimax.cn/anthropic/v1/messages' : 'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages');
    assert.equal(opts.headers['x-api-key'], mini ? 'private-mini-key' : 'private-bai-key');
    assert.equal(opts.redirect, 'error'); assert.equal(opts.method, 'POST'); assert.deepEqual(args.messages, [{ role: 'user', content: prompt }]);
    assert.equal(args.stream, false); assert.ok(args.max_tokens <= 2048); assert.match(args.system, /策略摘要/);
    return reply(JSON.stringify({ ...(mini ? decision : coach), analysis: 'PRIVATE_METADATA' }));
  });
  db.missingThrows = true;
  for (const [kind, provider, model, result] of [['decision', 'minimax', 'MiniMax-M3', decision], ['coach', 'bailian', 'qwen3.7-plus', coach]]) {
    const req = { ...input, kind, requestId: randomUUID(), provider, model };
    assert.deepEqual(await ai(db, owner, req), result);
    assert.deepEqual(await ai(db, owner, req), result);
    assert.deepEqual(db.list(feedback).at(-1), { ...db.list(feedback).at(-1), owner, handId, seq: 3, requestId: req.requestId,
      kind, status: 'ok', rationale: result.rationale, comment: result.comment || '' });
    await rejects(ai(db, owner, { ...req, seq: 4 }), 'AI_CONFLICT');
  }
  assert.equal(fetch.mock.callCount(), 2); assert.equal(db.list(feedback).length, 2); assert.equal(db.list(quotas)[0].count, 2);
  assert.doesNotMatch(JSON.stringify([db.list(ops), db.list(feedback)]), /PRIVATE|BTN open|private-.*key/);
});

test('range and recommend are text only; optional idempotency keys and owner isolation', async t => {
  const { db, fetch } = setup(t, () => reply('AA, AKs'));
  process.env.POKER_AI_DAILY_LIMIT = '1';
  const req = { kind: 'range', prompt, requestId };
  for (const who of [owner, owner, 'other_openid']) assert.deepEqual(await ai(db, who, req), { text: 'AA, AKs' });
  await rejects(ai(db, owner, { ...req, kind: 'recommend' }), 'AI_CONFLICT');
  await rejects(ai(db, owner, { kind: 'recommend', prompt }), 'AI_QUOTA');
  assert.deepEqual(await ai(db, 'third_openid', { kind: 'recommend', prompt }), { text: 'AA, AKs' });
  assert.equal(fetch.mock.callCount(), 3); assert.equal(db.list(feedback).length, 0);
});

test('concurrent duplicates and competing calls cannot spend a second slot', async t => {
  let release, started;
  const inFlight = new Promise(r => { started = r; });
  const { db, fetch } = setup(t, () => { started(); return new Promise(r => { release = () => r(reply(JSON.stringify(decision))); }); });
  process.env.POKER_AI_DAILY_LIMIT = '1';
  const first = ai(db, owner, input);
  await inFlight;
  try {
    await Promise.all([rejects(ai(db, owner, input), 'AI_PENDING'), ...Array.from({ length: 8 }, () => rejects(ai(db, owner, { ...input, requestId: randomUUID() }), 'AI_QUOTA'))]);
  } finally { release(); }
  assert.deepEqual(await first, decision); assert.equal(fetch.mock.callCount(), 1); assert.equal(db.list(ops).length, 1);
});

test('daily limit resets at Beijing midnight; op cache survives rollover', async t => {
  const { db, fetch } = setup(t); process.env.POKER_AI_DAILY_LIMIT = '1';
  let now = Date.parse('2026-12-11T15:59:59Z'); t.mock.method(Date, 'now', () => now);
  await ai(db, owner, input); now += 1000;
  await ai(db, owner, input); await ai(db, owner, { ...input, requestId: randomUUID() });
  assert.deepEqual(db.list(quotas).map(q => [q.day, q.count]), [['2026-12-11', 1], ['2026-12-12', 1]]); assert.equal(fetch.mock.callCount(), 2);
});

test('wire/decoded output limits, invalid actions, inline thinking, vendor errors stay private; no paid retry', async t => {
  const { db, fetch } = setup(t); process.env.POKER_AI_DAILY_LIMIT = '40';
  for (const [respond, code] of [
    [() => { throw Error('private endpoint failure'); }, 'AI_UNAVAILABLE'], [() => new Response('secret diagnostics', { status: 429 }), 'AI_UNAVAILABLE'],
    [() => new Response(' '.repeat(65537)), 'AI_OUTPUT'], [() => new Response('secret HTML'), 'AI_OUTPUT'],
    [() => reply(JSON.stringify({ ...decision, action: 'dance' })), 'AI_OUTPUT'], [() => reply(JSON.stringify({ ...decision, amount: -1 })), 'AI_OUTPUT'],
    [() => reply(JSON.stringify({ ...decision, rationale: '<think>secret</think>ok' })), 'AI_OUTPUT'], [() => reply('x'.repeat(8193)), 'AI_OUTPUT'],
    [() => Response.json({ content: [{ type: 'thinking', thinking: 'secret' }] }), 'AI_OUTPUT'],
    [() => Response.json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: JSON.stringify(decision) }] }), 'AI_OUTPUT'],
  ]) {
    fetch.mock.mockImplementation(respond); const before = fetch.mock.callCount(), req = { ...input, requestId: randomUUID() };
    await rejects(ai(db, owner, req), code); await rejects(ai(db, owner, req), code);
    assert.equal(fetch.mock.callCount(), before + 1); assert.equal(db.list(feedback).at(-1).status, 'unavailable');
  }
  assert.doesNotMatch(JSON.stringify([db.list(ops), db.list(feedback)]), /secret|private endpoint/);
});

test('absolute vendor deadline aborts an already-open slow response', async t => {
  const { db } = setup(t, (_url, { signal }) => new Response(new ReadableStream({ start(c) {
    signal.addEventListener('abort', () => c.error(Error('private timeout detail')), { once: true });
  } })));
  const nativeTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => nativeTimer(fn, ms === 20000 ? 5 : ms, ...args));
  await rejects(ai(db, owner, input), 'AI_TIMEOUT');
});

test('database failures fail closed; feedback repair never repeats a paid call', async t => {
  const { db, fetch } = setup(t); db.readFailure = true;
  await rejects(ai(db, owner, input), 'AI_UNAVAILABLE'); assert.equal(fetch.mock.callCount(), 0);
  db.readFailure = false; db.feedbackFailure = true;
  await rejects(ai(db, owner, input), 'AI_UNAVAILABLE'); assert.equal(fetch.mock.callCount(), 1);
  db.feedbackFailure = false;
  assert.deepEqual(await ai(db, owner, input), decision); assert.equal(fetch.mock.callCount(), 1); assert.equal(db.list(feedback).length, 1);
  db.updateFailure = true; const req = { ...input, requestId: randomUUID() };
  await rejects(ai(db, owner, req), 'AI_UNAVAILABLE'); db.updateFailure = false;
  await rejects(ai(db, owner, req), 'AI_PENDING'); assert.equal(fetch.mock.callCount(), 2);
});
