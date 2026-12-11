import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const runtime = new URL('./chatgpt-devkit/packages/local/dist/arena-responses.js', import.meta.url);
test('DevKit 实际 Responses 请求只在设置时传递推理强度及 token 预算', {skip:!existsSync(runtime) && '需先生成本地 ChatGPT 运行时'}, async t => {
  const bodies = [];
  t.mock.method(globalThis,'fetch',async (url,init) => {
    assert.equal(String(url),'https://api.openai.com/v1/responses');
    bodies.push(JSON.parse(init.body));
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed"}\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const {streamResponse} = await import(runtime);
  for (const params of [{effort:'high',maxOutputTokens:2048},{}]) {
    const result = await streamResponse('test-only',{model:'test',input:'prompt',...params},AbortSignal.timeout(1500));
    assert.equal(result.text,'ok');
  }
  assert.deepEqual(bodies[0],{...bodies[1],reasoning:{effort:'high'},max_output_tokens:2048});
  assert.equal('reasoning' in bodies[1] || 'max_output_tokens' in bodies[1],false);
});
