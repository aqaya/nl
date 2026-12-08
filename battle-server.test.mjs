import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

async function start(t, client, onLog = () => {}) {
  const logs = [];
  const server = battleServer({ client, logger: record => { logs.push(record); onLog(record); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (kind, from = origin, route = '/api/battle') => fetch(origin + route, { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, prompt: '测试牌局 JSON' }) });
  return { origin, post, logs };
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
  assert.deepEqual(await (await post('decision')).json(), { text: '{"action":"check","amount":0}' });
  assert.equal((await post('decision', 'https://example.invalid')).status, 403);
  assert.equal((await post('other')).status, 400);
  assert.deepEqual(await (await post('coach')).json(), { text: '跟注合理。' });
  assert.equal(calls.length, 2);
  assert.match(calls[1].instructions, /实际提交的动作/);
  assert.match(calls[1].instructions, /公开局面.*自己的底牌/);
  assert.match(calls[1].instructions, /不得使用对手底牌.*事后信息/);
  assert.match(calls[1].instructions, /简明中文纯文本/);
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
    assert.match(call.instructions, /rationale.*主要对手的位置.*双方合理范围/);
    assert.match(call.instructions, /不指定对手底牌/);
  }
  assert.deepEqual(logs.filter(r => r.event === 'model_output').map(r => r.output), replies);
  assert.doesNotMatch(JSON.stringify(logs.filter(r => r.event !== 'model_output')), /跟注合理/);
  assert.doesNotMatch(JSON.stringify(logs), /example\.invalid/);
  assert.equal(calls[0].model, 'gpt-6.2-astra');
  assert.deepEqual(calls[0].input, [{ role: 'user', content: '测试牌局 JSON' }]);
  assert.match(calls[0].instructions, /决策/);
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
  const { origin, logs } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing: true }),
    listModels: async () => [{ slug: 'private-model' }],
    streamResponse: () => { called(); return waiting; },
  }, record => { if (record.event === 'end') closed(); });
  const req = request(origin + '/api/battle', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' } });
  req.on('error', () => {}); // Expected socket hang-up from destroy().
  req.end(JSON.stringify({ kind: 'decision', prompt: 'private-prompt' }));
  await started;
  req.destroy();
  await terminal;
  finishModel(Error('private-error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checkTraces(logs), [['battle', 'decision', 'other', 'abort', 499, 'client_abort']]);
  assert.equal(logs.find(r => r.event === 'model_call').prompt, 'private-prompt');
  assert.doesNotMatch(JSON.stringify(logs), /private-error|private-model/);
});
