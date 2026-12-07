import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

async function start(t, options) {
  const server = battleServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (kind, from = origin) => fetch(`${origin}/api/battle`, { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, prompt: '测试牌局 JSON' }) });
  return { origin, post };
}

test('预设和决策使用服务端 OpenAI 配置，不暴露密钥', async t => {
  let calls = 0;
  const model = process.env.OPENAI_MODEL || 'gpt-6.2-astra';
  const { origin, post } = await start(t, { key: 'unit-test-only', request: async (url, opts) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(opts.headers.Authorization, 'Bearer unit-test-only');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, model);
    assert.equal(body.response_format.type, 'json_object');
    assert.equal(body.messages[1].content, '测试牌局 JSON');
    return Response.json({ choices: [{ message: { content: '{"action":"check"}' } }] });
  } });
  const html = await (await fetch(origin)).text();
  assert.ok(html.includes(`<meta name="battle-openai-model" content="${model}">`));
  assert.ok(!html.includes('unit-test-only'));
  for (const kind of ['preset','decision']) assert.deepEqual(await (await post(kind)).json(), { text: '{"action":"check"}' });
  assert.equal((await post('decision', 'https://example.invalid')).status, 403);
  assert.equal((await post('other')).status, 400);
  assert.equal(calls, 2);
});

test('未配 Key 可打开离线页面，不请求 OpenAI', async t => {
  const { origin, post } = await start(t, { key: '', request: () => assert.fail('离线不应发起请求') });
  assert.doesNotMatch(await (await fetch(origin)).text(), /<meta name="battle-openai-model"/);
  assert.equal((await post('decision')).status, 503);
});

test('服务商报错只返回状态，不转发原始错误内容', async t => {
  const { post } = await start(t, { key: 'unit-test-only', request: async () => new Response('provider detail', { status: 401 }) });
  const r = await post('decision');
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'OpenAI HTTP 401' });
});
