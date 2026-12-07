import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

async function start(t, client) {
  const server = battleServer({ client });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (kind, from = origin, route = '/api/battle') => fetch(origin + route, { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, prompt: '测试牌局 JSON' }) });
  return { origin, post };
}

test('翻前场景和对手决策使用独立的套餐请求', async t => {
  const calls = [];
  const { origin, post } = await start(t, {
    getSession: async () => ({ status: 'connected', sharing: true, identity: { email: 'private@example.invalid' } }),
    listModels: async () => [{ slug: 'default-model' }, { slug: 'gpt-6.2-astra' }],
    streamResponse: async opts => { calls.push(opts); return { text: '{"action":"check"}' }; },
  });
  const html = await (await fetch(origin)).text();
  assert.match(html, /<meta name="battle-chatgpt-model" content="gpt-6.2-astra">/);
  assert.ok(!html.includes('private@example.invalid'));
  assert.equal((await post('preset')).status, 200);
  assert.deepEqual(await (await post('decision')).json(), { text: '{"action":"check"}' });
  assert.equal((await post('decision', 'https://example.invalid')).status, 403);
  assert.equal((await post('other')).status, 400);
  assert.equal(calls.length, 2);
  assert.match(calls[0].instructions, /不生成公共牌/);
  assert.equal(calls[1].model, 'gpt-6.2-astra');
  assert.deepEqual(calls[1].input, [{ role: 'user', content: '测试牌局 JSON' }]);
  assert.match(calls[1].instructions, /决策/);
});

test('未授权不推理；同源主动登录后使用套餐实际可选模型，限额错误不泄露详情', async t => {
  let sharing = false, logins = 0;
  const { origin, post } = await start(t, {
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
});
