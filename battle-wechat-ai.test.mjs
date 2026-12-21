import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import backend from './wechat/cloudfunctions/poker/ai.js';

const { ai, configuredModel } = backend;
const require = createRequire(import.meta.url);
const deepSeek = { provider: 'minimax', model: 'DeepSeek-Flash' };
function mutableConfig(t) {
  const config = require('./wechat/cloudfunctions/poker/ai-config.json');
  const saved = { ...config };
  t.after(() => Object.assign(config, saved));
  return config;
}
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
  const events = [];
  for (const level of ['info', 'warn', 'log', 'error'])
    t.mock.method(console, level, (...args) => events.push([level, ...args]));
  const fetch = t.mock.method(globalThis, 'fetch', responder);
  return { db: database(), fetch, events };
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code && !/private|secret|PRIVATE/.test(e.message));

test('configuredModel returns only the deployment pair; invalid endpoint, key or quota never falls back', async t => {
  const { db, fetch, events } = setup(t);
  process.env.OPENAI_API_KEY = 'private-openai-key';
  assert.deepEqual(require('./wechat/cloudfunctions/poker/ai-config.json'), deepSeek);
  assert.equal(Object.hasOwn(backend,'modelOptions'), false);
  assert.deepEqual(configuredModel(), deepSeek);
  async function assertOffline() {
    assert.equal(configuredModel(), null);
    await rejects(ai(db, owner, input), 'AI_OFFLINE');
  }
  process.env.MINIMAX_ENDPOINT = 'https://api.minimax.cn.evil.invalid';
  await assertOffline();
  delete process.env.MINIMAX_ENDPOINT;
  delete process.env.MINIMAX_API_KEY;
  await assertOffline();
  process.env.MINIMAX_API_KEY = 'private-mini-key';
  for (const v of ['NaN', '-2', '10001', '0', '', '1.5']) {
    process.env.POKER_AI_DAILY_LIMIT = v;
    await assertOffline();
  }
  assert.deepEqual(events, []);
  assert.equal(fetch.mock.callCount(), 0); assert.equal(db.list(quotas).length, 0);
});

test('malformed provider or model in cloud config fails closed before reservation', async t => {
  const { db, fetch } = setup(t), config = mutableConfig(t);
  for (const field of ['provider', 'model']) {
    for (const value of [null, [], {}, 7, '', '  ', 'https://private.invalid/model', ...(field === 'provider' ? ['__proto__', 'unknown'] : [])]) {
      Object.assign(config, deepSeek, { [field]: value });
      assert.equal(configuredModel(), null);
      await rejects(ai(db, owner, input), 'AI_OFFLINE');
    }
    Object.assign(config, deepSeek);
    delete config[field];
    assert.equal(configuredModel(), null);
    await rejects(ai(db, owner, input), 'AI_OFFLINE');
  }
  assert.equal(fetch.mock.callCount(), 0); assert.equal(db.list(ops).length, 0); assert.equal(db.list(quotas).length, 0);
});

function assertMessagesWire(call, url, model, key, budget) {
  const [target, opts] = call.arguments, headers = new Headers(opts.headers), body = JSON.parse(opts.body);
  assert.equal(target, url); assert.equal(body.model, model);
  assert.equal(headers.get('x-api-key'), key); assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.equal(headers.get('authorization'), null); assert.equal(opts.redirect, 'error'); assert.equal(opts.method, 'POST');
  assert.deepEqual(body.messages, [{ role: 'user', content: prompt }]);
  assert.equal(body.stream, false); assert.equal(body.max_tokens, budget);
  return body;
}
const miniUrl = 'https://api.minimax.cn/anthropic/v1/messages';

test('all four AI kinds use DeepSeek on MiniMax even when every vendor has credentials', async t => {
  const { db, fetch } = setup(t);
  process.env.OPENAI_API_KEY = 'private-openai-key';
  for (const [kind, result, budget] of [['decision', decision, 8096], ['coach', coach, 1200], ['range', { text: 'AA' }, 2048], ['recommend', { text: 'KK' }, 2048]]) {
    fetch.mock.mockImplementation(() => reply(result.text || JSON.stringify(result)));
    const args = result.text ? { prompt } : input;
    assert.deepEqual(await ai(db, owner, { ...args, kind, requestId: randomUUID() }), result);
    assertMessagesWire(fetch.mock.calls.at(-1), miniUrl, deepSeek.model, 'private-mini-key', budget);
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test('DeepSeek-Flash 范围构建保留输出预算，截断时不解析半截结果、不重复计费',async t=>{
  const {db,fetch,events}=setup(t,()=>Response.json({stop_reason:'max_tokens',content:[{type:'thinking',thinking:'private'},{type:'text',text:'{"choice":1'}]}));
  const req={kind:'range-builder',requestId:randomUUID(),prompt};
  for(let i=0;i<2;i++) await rejects(ai(db,owner,req),'AI_TOKEN_LIMIT');
  assert.equal(fetch.mock.callCount(),1); assert.equal(db.list(quotas)[0].count,1);
  assertMessagesWire(fetch.mock.calls[0],miniUrl,deepSeek.model,'private-mini-key',8096);
  assert.match(JSON.stringify(events),/TOKEN_LIMIT/); assert.doesNotMatch(JSON.stringify(events),/private/);
});

test('rejects untrusted selectors, transport fields, oversized prompts and bad refs before quota', async t => {
  const { db, fetch } = setup(t);
  for (const extra of [deepSeek, { provider: 'minimax' }, { model: deepSeek.model }, { provider: undefined }, { model: undefined },
    { provider: '__proto__' }, { provider: ['minimax'] }, { provider: 'minimax', model: 'qwen3.7-plus' },
    { url: 'http://localhost/' }, { apiKey: 'client' }, { owner: 'other' }, { max_tokens: 99999 },
    { kind: 'toString' }, { seq: 0 }, { seq: 2049 }, { requestId: '../bad' }, { handId: '' }, { seq: undefined }, { prompt: ' ' }, { prompt: '汉'.repeat(8193) }])
    await rejects(ai(db, owner, { ...input, ...extra }), 'AI_INPUT');
  await rejects(ai(db, '', input), 'AI_INPUT');
  process.env.MINIMAX_ENDPOINT = 'https://api.minimax.cn/anthropic/v1/messages?other=true';
  await rejects(ai(db, owner, input), 'AI_OFFLINE');
  assert.equal(fetch.mock.callCount(), 0); assert.equal(db.list(quotas).length, 0);
});

test('configured MiniMax and Bailian models: fixed wire, public reply, correlated feedback only', async t => {
  const { db, fetch, events } = setup(t), config = mutableConfig(t);
  db.missingThrows = true;
  for (const [kind, provider, model, result, url, key] of [
    ['decision', 'minimax', 'MiniMax-M3', decision, miniUrl, 'private-mini-key'],
    ['coach', 'bailian', 'qwen3.7-plus', coach, 'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages', 'private-bai-key'],
  ]) {
    Object.assign(config, { provider, model });
    assert.deepEqual(configuredModel(), { provider, model });
    fetch.mock.mockImplementation(() => {
      events.push(['fetch']);
      return reply(JSON.stringify({ ...result, analysis: 'PRIVATE_METADATA' }));
    });
    const req = { ...input, kind, requestId: randomUUID() };
    assert.deepEqual(await ai(db, owner, req), result);
    assert.match(assertMessagesWire(fetch.mock.calls.at(-1), url, model, key, 1200).system, /策略摘要/);
    assert.deepEqual(await ai(db, owner, req), result);
    assert.deepEqual(db.list(feedback).at(-1), { ...db.list(feedback).at(-1), owner, handId, seq: 3, requestId: req.requestId,
      kind, status: 'ok', rationale: result.rationale, comment: result.comment || '' });
    await rejects(ai(db, owner, { ...req, seq: 4 }), 'AI_CONFLICT');
    assert.deepEqual(events.splice(0), [['info', 'POKER_AI_REQUEST', kind, provider, model], ['fetch']]);
  }
  assert.equal(fetch.mock.callCount(), 2); assert.equal(db.list(feedback).length, 2); assert.equal(db.list(quotas)[0].count, 2);
  assert.doesNotMatch(JSON.stringify([db.list(ops), db.list(feedback)]), /PRIVATE|BTN open|private-.*key/);
});

test('switch to OpenAI replays completed requests without spending; fresh IDs use the new model', async t => {
  const { db, fetch } = setup(t), config = mutableConfig(t);
  assert.deepEqual(await ai(db, owner, input), decision);
  assertMessagesWire(fetch.mock.calls[0], miniUrl, deepSeek.model, 'private-mini-key', 8096);

  process.env.OPENAI_API_KEY = 'private-openai-key';
  const selected = { provider: 'openai', model: 'gpt-6.3-astra' };
  Object.assign(config, selected);
  assert.deepEqual(configuredModel(), selected);
  const next = { ...decision, amount: 12 };
  fetch.mock.mockImplementation(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(next) } }] }));
  assert.deepEqual(await ai(db, owner, input), decision);
  assert.equal(fetch.mock.callCount(), 1); assert.equal(db.list(quotas)[0].count, 1); assert.equal(db.list(feedback).length, 1);
  assert.deepEqual(await ai(db, owner, { ...input, requestId: randomUUID() }), next);
  assert.equal(fetch.mock.callCount(), 2); assert.equal(db.list(quotas)[0].count, 2);
  const [url, opts] = fetch.mock.calls[1].arguments, headers = new Headers(opts.headers), body = JSON.parse(opts.body);
  assert.equal(url, 'https://api.openai.com/v1/chat/completions'); assert.equal(body.model, selected.model);
  assert.equal(headers.get('authorization'), 'Bearer private-openai-key'); assert.equal(headers.get('x-api-key'), null);
  assert.equal(headers.get('anthropic-version'), null); assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.messages[1], { role: 'user', content: prompt });
});

test('pre-upgrade paid coach result can repair feedback without credentials or a second charge', async t => {
  const { db, fetch } = setup(t);
  delete process.env.MINIMAX_API_KEY;
  const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const opId = digest([owner, requestId]).slice(0, 32);
  const fingerprint = digest(['coach', handId, input.seq, prompt, 'minimax', 'MiniMax-M3']);
  await db.runTransaction(tx => tx.collection(ops).doc(opId).set({data:{fingerprint, state:'done', result:coach}}));
  assert.deepEqual(await ai(db, owner, {...input, kind:'coach'}), coach);
  await rejects(ai(db, owner, {...input, kind:'coach', prompt:'different'}), 'AI_CONFLICT');
  assert.equal(db.list(feedback).length, 1); assert.equal(fetch.mock.callCount(), 0); assert.equal(db.list(quotas).length, 0);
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

test('a single fenced JSON decision is accepted without accepting surrounding text or invalid actions', async t => {
  const fence = value => '```json\n' + JSON.stringify(value) + '\n```';
  const {db,fetch} = setup(t, () => reply(fence(decision)));
  assert.deepEqual(await ai(db,owner,input),decision);
  for (const text of [fence(decision)+'\nextra', fence({...decision,action:'dance'}), fence(decision)+'\n'+fence(decision)]) {
    fetch.mock.mockImplementation(() => reply(text));
    await rejects(ai(db,owner,{...input,requestId:randomUUID()}),'AI_OUTPUT');
  }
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

test('HTTP refusal logs only the request metadata and status, not the body or cached retries', async t => {
  const { db, fetch, events } = setup(t);
  process.env.POKER_AI_DAILY_LIMIT = '1';
  fetch.mock.mockImplementation(() => {
    events.push(['fetch']);
    return new Response('secret vendor diagnostics', { status: 403, statusText: 'private reason' });
  });
  await rejects(ai(db, owner, input), 'AI_UNAVAILABLE');
  assert.deepEqual(events.splice(0), [
    ['info', 'POKER_AI_REQUEST', input.kind, deepSeek.provider, deepSeek.model],
    ['fetch'], ['warn', 'POKER_AI_HTTP', 403],
  ]);
  await rejects(ai(db, owner, input), 'AI_UNAVAILABLE');
  await rejects(ai(db, owner, { ...input, requestId: randomUUID() }), 'AI_QUOTA');
  assert.deepEqual(events, []); assert.equal(fetch.mock.callCount(), 1);
});

const vendorJSON = Buffer.from(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(decision) }], stop_reason: 'end_turn' }));
function incoming(statusCode, chunks = [vendorJSON], headers = {}) {
  return Object.assign(Readable.from(chunks), { statusCode, headers });
}
function setupHttps(t, respond) {
  const { db, events } = setup(t); // setup's fetch mock restores the original after the test.
  globalThis.fetch = undefined;
  const request = t.mock.method(https, 'request', (url, options, callback) => {
    // Bound even a broken redirect/retry loop; the extra call is still recorded.
    if (request.mock.callCount()) throw Error('unexpected second request');
    const req = new EventEmitter();
    req.end = t.mock.fn(() => queueMicrotask(() => respond(callback, req, options.signal)));
    return req;
  });
  return { db, events, request };
}

test('without fetch, HTTPS posts authenticated JSON to MiniMax and replays the cached decision', async t => {
  const { db, events, request } = setupHttps(t, callback => {
    events.push(['https']);
    callback(incoming(200, [vendorJSON.subarray(0, 20), vendorJSON.subarray(20)]));
  });
  assert.deepEqual(await ai(db, owner, input), decision);
  assert.deepEqual(await ai(db, owner, input), decision);
  assert.equal(request.mock.callCount(), 1);
  const { arguments: [url, { method, headers, signal }], result: req } = request.mock.calls[0];
  assert.equal(String(url), miniUrl); assert.equal(method, 'POST'); assert.ok(signal instanceof AbortSignal);
  const wireHeaders = new Headers(headers);
  assert.equal(wireHeaders.get('content-type'), 'application/json');
  assert.equal(wireHeaders.get('x-api-key'), 'private-mini-key');
  assert.equal(wireHeaders.get('anthropic-version'), '2023-06-01');
  assert.equal(wireHeaders.get('authorization'), null);
  assert.equal(req.end.mock.callCount(), 1);
  const body = JSON.parse(req.end.mock.calls[0].arguments[0]);
  assert.equal(body.model, deepSeek.model); assert.equal(body.stream, false);
  assert.match(body.system, /策略摘要/); assert.equal(body.max_tokens, 8096);
  assert.deepEqual(body.messages, [{ role: 'user', content: prompt }]);
  assert.deepEqual(events, [['info', 'POKER_AI_REQUEST', input.kind, deepSeek.provider, deepSeek.model], ['https']]);
  assert.equal(db.list(quotas)[0].count, 1); assert.equal(db.list(feedback).length, 1);
});

for (const [label, respond, code] of [
  ['HTTP refusal', cb => cb(incoming(503)), 'AI_UNAVAILABLE'],
  ['redirect with Location', cb => cb(incoming(307, [vendorJSON], { location: 'https://elsewhere.invalid/' })), 'AI_UNAVAILABLE'],
  ['request error', (_cb, req) => req.emit('error', Error('private transport detail')), 'AI_UNAVAILABLE'],
  ['interrupted response', cb => cb(incoming(200, (async function* () {
    yield vendorJSON;
    throw Error('private connection reset');
  })())), 'AI_UNAVAILABLE'],
  ['oversized content-length', cb => cb(incoming(200, [vendorJSON], { 'content-length': '65537' })), 'AI_OUTPUT'],
  // Valid JSON padded with whitespace: only the cumulative wire limit should reject it.
  ['oversized chunked body', cb => cb(incoming(200, [Buffer.alloc(65536, 32), vendorJSON])), 'AI_OUTPUT'],
]) {
  test(`without fetch, HTTPS rejects ${label} without another network call`, async t => {
    const { db, request } = setupHttps(t, respond);
    await rejects(ai(db, owner, input), code);
    await rejects(ai(db, owner, input), code);
    assert.equal(request.mock.callCount(), 1); assert.equal(db.list(quotas)[0].count, 1);
  });
}

test('without fetch, the vendor deadline aborts the HTTPS request without retrying', async t => {
  let aborted = false;
  const { db, request } = setupHttps(t, (_cb, req, signal) => {
    signal.addEventListener('abort', () => {
      aborted = true;
      req.emit('error', Error('private abort detail'));
    }, { once: true });
  });
  const nativeTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => nativeTimer(fn, ms === 50000 ? 5 : ms, ...args));
  await rejects(ai(db, owner, input), 'AI_TIMEOUT');
  assert.equal(aborted, true);
  await rejects(ai(db, owner, input), 'AI_TIMEOUT');
  assert.equal(request.mock.callCount(), 1);
});

test('absolute vendor deadline aborts an already-open slow response', async t => {
  const { db } = setup(t, (_url, { signal }) => new Response(new ReadableStream({ start(c) {
    signal.addEventListener('abort', () => c.error(Error('private timeout detail')), { once: true });
  } })));
  const nativeTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => nativeTimer(fn, ms === 50000 ? 5 : ms, ...args));
  await rejects(ai(db, owner, input), 'AI_TIMEOUT');
});

test('a failed coach result becomes terminal only after its unavailable feedback is durable',async t=>{
  const {db,fetch}=setup(t,()=>new Response('unavailable',{status:503}));
  const job={...input,kind:'coach'};
  db.feedbackFailure=true;
  await assert.rejects(ai(db,owner,job),e=>e.code==='AI_UNAVAILABLE' && !e.feedbackSaved);
  db.feedbackFailure=false;
  await assert.rejects(ai(db,owner,job),e=>e.code==='AI_UNAVAILABLE' && e.feedbackSaved===true);
  assert.equal(db.list(feedback)[0].status,'unavailable'); assert.equal(fetch.mock.callCount(),1);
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
