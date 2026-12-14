import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

const html = await readFile(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8');
const transport = html.slice(html.indexOf('const LLM_EFFORT_SIMPLE'), html.indexOf('let llmRequestId'));
const browser = (fetch, origin = 'http://127.0.0.1:8787', extras = {}) => runInNewContext(transport + '\n;({ bmModels, bmRequest, bmModelSuggestions })', {
  fetch, location: new URL(origin), URL, TextDecoder, TextEncoder, AbortController, AbortSignal,
  console: { log: assert.fail, warn: assert.fail, error: assert.fail }, ...extras,
});
const decision = { action: 'raise', amount: 3.5, rationale:'用加注向听牌收取价格。' };
const observation = Object.freeze({ seat: 'btn', legalActions: ['raise', 'fold'] });
const local = Object.freeze({ name: 'local', provider: 'openai', model: 'served-name', endpoint: 'http://127.0.0.1:5000/exact/path' });
const json = value => new Response(JSON.stringify(value));
const completion = text => json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] });
const plain = value => JSON.parse(JSON.stringify(value)); // compare across VM realms

async function serve(t, mini = {}) {
  const calls = [], logs = [];
  const state = { sharing: true, slugs: ['arena', 'second', 'second'], text: JSON.stringify(decision), lists: 0 };
  const client = {
    getSession: async () => ({ status: 'connected', sharing: state.sharing }),
    listModels: async ({ signal }) => { signal.throwIfAborted(); state.lists++; return state.slugs.map(slug => ({ slug, displayName: 'private' })); },
    streamResponse: async opts => { calls.push(opts); return state.respond ? state.respond(opts) : { text: state.text }; },
  };
  const server = battleServer({ client, logger: record => logs.push(record), history: { close: async () => {} }, minimaxApiKey: '', minimaxFetch: assert.fail, ...mini });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (route, data, headers = {}) => fetch(origin + '/api/benchmark/' + route, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
  return { state, origin, calls, logs, post };
}

test('loopback catalog, per-request authorization and isolation from normal battle model, history and logs', async t => {
  const { state, origin, post, calls, logs } = await serve(t);
  const wires = [];
  const b = browser((url, opts) => {
    wires.push([url, JSON.parse(opts.body), opts.headers]);
    return fetch(url, { ...opts, headers: { ...opts.headers, Origin: origin } });
  }, origin);
  assert.match(await (await fetch(origin)).text(), /battle-chatgpt-model" content="arena"/);
  state.slugs = ['second', 'second', null, '<unsafe>'];
  assert.deepEqual(plain(await b.bmModels()), ['second']);
  const profile = Object.freeze({ provider: 'chatgpt', name: 'private', model: 'second', key: 'secret', endpoint: 'https://other.invalid' });
  assert.deepEqual(plain(await b.bmRequest(profile, observation)), decision);
  assert.deepEqual(wires.map(([url, payload]) => [url, payload]), [[origin + '/api/benchmark/models', {}],
    [origin + '/api/benchmark/decision', { model: 'second', observation }]]);
  assert.doesNotMatch(JSON.stringify(wires), /secret|private|other\.invalid/);
  assert.equal(calls[0].model, 'second');
  assert.deepEqual(calls[0].input, [{ role: 'user', content: JSON.stringify(observation) }]);
  await browser((url, opts) => {
    assert.equal(JSON.parse(opts.body).messages[0].content, calls[0].instructions);
    return completion(JSON.stringify(decision));
  }).bmRequest(local, observation);
  state.slugs = [];
  assert.equal((await post('decision', { model: 'second', observation })).status, 403);
  state.sharing = false;
  const lists = state.lists;
  assert.equal((await post('models', {})).status, 403);
  assert.equal((await post('decision', { model: 'second', observation })).status, 403);
  assert.equal(state.lists, lists);
  assert.equal(calls.length, 1);
  assert.deepEqual(logs.map(r => [r.route,r.provider,r.event]), [['benchmark','chatgpt','model_call'],['benchmark','chatgpt','model_output']]);
  assert.equal(logs[0].requestId, logs[1].requestId);
  assert.deepEqual(logs[0].input, {model:'second', instructions:calls[0].instructions, input:calls[0].input});
  assert.deepEqual(JSON.parse(logs[1].output), decision);
  assert.doesNotMatch(JSON.stringify(logs), /secret|private|other\.invalid/);
  await fetch(origin + '/api/battle', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'decision', prompt: 'ordinary' }) });
  assert.equal(calls[1].model, 'arena');
});

test('reject nonlocal host, wrong origin/method, extra credentials, URLs or history fields before SDK lookup', async t => {
  const { origin, post, state, calls } = await serve(t);
  for (const route of ['models', 'decision', 'minimax']) {
    assert.equal((await fetch(`${origin}/api/benchmark/${route}`)).status, 404);
    const forged = request(`${origin}/api/benchmark/${route}`, { method: 'POST', headers: { Host: 'evil.invalid', Origin: 'http://evil.invalid', 'Content-Type': 'application/json' } });
    forged.end('{}');
    const [resp] = await once(forged, 'response');
    assert.equal(resp.statusCode, 403); resp.resume();
    assert.equal((await post(route, {}, { Origin: 'https://evil.invalid' })).status, 403);
    assert.equal((await post(route, {}, { 'Content-Type': 'text/plain' })).status, 403);
    assert.equal((await post(route + '?key=x', {})).status, 404);
    assert.equal((await post(route, { key: 'x' })).status, 400);
  }
  for (const input of [null, [], { model: 'second' }, { model: 'second', observation: [] },
    ...['endpoint', 'handId', 'instructions', 'key'].map(k => ({ model: 'second', observation, [k]: 'untrusted' }))]) {
    assert.equal((await post('decision', input)).status, 400);
  }
  assert.equal((await post('decision', { model: 'second', observation: { value: 'x'.repeat(65536) } })).status, 413);
  assert.equal(state.lists, 0);
  assert.equal(calls.length, 0);
});

test('benchmark history reads validate local requests and never call a model', async t => {
  const {post,logs} = await serve(t);
  const runId='00000000-0000-4000-8000-000000000001';
  for (const [route,payload] of [['runs',{page:1}],['hands',{runId,page:1}],['hand',{runId,seq:6000}]]) {
    assert.equal((await post(route,payload,{Origin:'https://other.invalid'})).status,403);
    assert.equal((await post(route,{...payload,other:1})).status,400);
    assert.equal((await post(route,payload)).status,503);
  }
  assert.equal((await post('hand',{runId,seq:6001})).status,400);
  assert.equal((await post('hands',{runId:'not-a-uuid',page:1})).status,400);
  assert.equal((await post('runs',{page:0})).status,400);
  assert.deepEqual(logs,[]);
});

test('direct provider envelopes, defaults and credentials stay confined to the chosen full endpoint', async () => {
  const results = [];
  const b = browser((url, opts) => {
    const payload = JSON.parse(opts.body);
    assert.equal(opts.redirect, 'error'); assert.equal(opts.credentials, 'omit'); assert.equal(opts.referrerPolicy, 'no-referrer');
    results.push({ url, headers: opts.headers, payload });
    return payload.system ? json({ content: [{ type: 'thinking', thinking: 'ignore' }, { type: 'text', text: JSON.stringify(decision) }] })
      : completion(JSON.stringify(decision));
  });
  const custom = 'https://custom.invalid/provider/full?api-version=1';
  for (const profile of [local, { ...local, endpoint: custom, key: 'openai-key' },
    { provider: 'bailian', endpoint: custom, key: 'bailian-key' }]) {
    assert.deepEqual(plain(await b.bmRequest(Object.freeze(profile), observation)), decision);
  }
  assert.deepEqual(results.map(r => r.url), [local.endpoint, custom, custom]);
  assert.deepEqual(results.map(r => [r.headers.Authorization, r.headers['x-api-key']]), [[undefined, undefined], ['Bearer openai-key', undefined],
    [undefined, 'bailian-key']]);
  for (const { payload } of results) {
    assert.equal(payload.system || payload.messages[0].content, results[0].payload.messages[0].content);
    assert.equal(payload.messages.at(-1).content, JSON.stringify(observation));
    assert.doesNotMatch(JSON.stringify(payload), /-key/);
  }
  assert.equal(results[2].payload.thinking.type, 'enabled');
  for (const endpoint of ['http://127.0.0.1.invalid/x', 'http://192.168.1.1/x', '/relative', 'https://user@remote.invalid/x', 'ftp://localhost/a']) {
    await assert.rejects(b.bmRequest({ ...local, endpoint }, observation));
  }
  await assert.rejects(browser(assert.fail, 'https://remote.invalid').bmModels(), /本机/);
  assert.equal(results.length, 3);
});

test('GPT presets send distinct model IDs through their selected providers', async t => {
  const { state, origin, calls } = await serve(t);
  const gpt = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-terra'];
  state.slugs = [...gpt];
  const plan = browser((url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, Origin: origin } }), origin);
  assert.deepEqual(plain(await plan.bmModels()), gpt);
  for (const model of gpt) await plan.bmRequest({ provider: 'chatgpt', model }, observation);
  state.slugs = [gpt[0]];
  await assert.rejects(plan.bmRequest({ provider: 'chatgpt', model: gpt[1] }, observation), /403/);
  assert.deepEqual(calls.map(c => c.model), gpt);

  for (const model of gpt) {
    const b = browser((url, opts) => {
      const body = JSON.parse(opts.body);
      assert.equal(body.model, model);
      assert.equal(url, local.endpoint);
      assert.equal(opts.headers.Authorization, 'Bearer test-key');
      assert.equal(body.max_completion_tokens, 2048);
      assert.equal(body.messages[0].content, calls.find(c=>c.model===model).instructions);
      assert.match(body.messages[0].content,/Return only one JSON object/);
      assert.doesNotMatch(JSON.stringify(body.messages),/\p{Script=Han}/u);
      assert.ok(!('max_tokens' in body));
      return completion(JSON.stringify(decision));
    });
    assert.ok(b.bmModelSuggestions('openai').includes(model));
    assert.deepEqual(plain(await b.bmRequest({ ...local, model, key: 'test-key' }, observation)), decision);
  }
});

test('MiniMax calls go through the local server, with server or seat credentials and no ChatGPT session', async t => {
  const upstream = [];
  const ok = () => json({content:[{type:'thinking',thinking:'private'}, {type:'text',text:JSON.stringify(decision)}]});
  let respond = ok;
  const {state, origin, logs, post} = await serve(t, { minimaxApiKey: 'server-secret', minimaxFetch: (url, opts) => {
    upstream.push([url, opts]); return respond();
  }});
  state.sharing = false;
  const wires = [];
  const b = browser((url, opts) => {
    wires.push([url, opts.headers, JSON.parse(opts.body)]);
    return fetch(url, {...opts, headers:{...opts.headers, Origin:origin}});
  }, origin);
  for (const [model, key] of [['MiniMax-M3', undefined], ['MiniMax-M4', 'seat-secret'], ['MiniMax-M3.1-Flash', undefined]]) {
    assert.ok(b.bmModelSuggestions('minimax').includes(model));
    assert.deepEqual(plain(await b.bmRequest({provider:'minimax', model, key}, observation)), decision);
    const [url, headers, payload] = wires.at(-1);
    assert.equal(url, origin+'/api/benchmark/minimax');
    assert.equal(headers['x-api-key'], key);
    assert.deepEqual(payload, {model, observation});
    const [dest, opts] = upstream.at(-1), body = JSON.parse(opts.body);
    assert.equal(dest, 'https://api.minimax.cn/anthropic/v1/messages');
    assert.equal(opts.headers['x-api-key'], key || 'server-secret');
    assert.equal(opts.redirect, 'error'); assert.equal(body.model, model);
    assert.match(body.system,/^你是无限注德州扑克选手。/);
    assert.deepEqual(body.messages, [{role:'user',content:JSON.stringify(observation)}]);
    assert.deepEqual(body.thinking, {type:'adaptive'});
    assert.equal(body.max_tokens, 131072);
    assert.equal(body.output_config?.effort, model.endsWith('Flash') ? 'low' : model === 'MiniMax-M4' ? 'max' : undefined);
  }
  assert.doesNotMatch(JSON.stringify(wires), /server-secret/);
  const payload = {model:'MiniMax-M3', observation};
  await assert.rejects(browser(assert.fail, 'https://remote.invalid').bmRequest({provider:'minimax'}, observation), /本机/);
  for (const extra of [{ endpoint:'https://other.invalid' }, {key:'private'}, {instructions:'private'}]) {
    assert.equal((await post('minimax', {...payload, ...extra})).status, 400);
  }
  assert.equal(upstream.length, 3);
  respond = () => json({content:[{type:'thinking',thinking:'x'.repeat(300000)}, {type:'text',text:JSON.stringify(decision)}]});
  assert.deepEqual(plain(await b.bmRequest({provider:'minimax',model:payload.model}, observation)), decision);
  for (const [status, makeResponse] of [[429, () => new Response('private', {status:429})], [502, () => json({content:[]})],
    [502, () => new Response('x'.repeat(4 * 1024 * 1024 + 1))]]) {
    respond = makeResponse;
    const res = await post('minimax', payload);
    assert.equal(res.status, status); assert.doesNotMatch(await res.text(), /private|secret/);
  }
  const page = await (await fetch(origin)).text();
  assert.match(page, /benchmark-minimax-key-configured" content="true"/);
  assert.doesNotMatch(page, /server-secret/);
  respond = () => new Response('private upstream error', {status:401});
  for (const [key, message] of [[undefined, /401：MiniMax 拒绝了服务器的 API Key/], ['seat-secret', /401：MiniMax 拒绝了该座位的 API Key/]]) {
    await assert.rejects(b.bmRequest({provider:'minimax', model:payload.model, key}, observation), message);
  }
  const noKey = await serve(t);
  assert.match(await (await fetch(noKey.origin)).text(), /benchmark-minimax-key-configured" content="false"/);
  const missing = browser((url, opts) => fetch(url, {...opts, headers:{...opts.headers, Origin:noKey.origin}}), noKey.origin);
  await assert.rejects(missing.bmRequest({provider:'minimax', model:payload.model}, observation), /503：服务器未配置 MINIMAX_API_KEY/);
  assert.equal(state.lists, 0);
  assert.deepEqual(logs.filter(r => r.event === 'model_call').map(r => r.input), upstream.map(([,opts]) => JSON.parse(opts.body)));
  assert.deepEqual(logs.slice(0,2).map(r => r.event), ['model_call','model_output']);
  assert.equal(logs.at(-1).event, 'model_error'); assert.equal(logs.at(-1).status, 401);
  assert.equal(logs.at(-1).requestId, logs.at(-2).requestId);
  const {request, response} = logs[1].exchange;
  assert.deepEqual(request, {method:'POST',url:upstream[0][0],headers:{...upstream[0][1].headers,'x-api-key':'[已隐藏]'},body:JSON.parse(upstream[0][1].body)});
  assert.equal(response.body, await ok().text()); assert.equal(response.complete, true);
  assert.equal(response.status, 200); assert.equal(response.headers['content-type'],ok().headers.get('content-type'));
  assert.equal(logs.at(-1).exchange.response.body, 'private upstream error');
  const oversized = logs.find(r => r.exchange?.response?.complete === false);
  assert.equal(oversized.exchange.response.body.length, 4 * 1024 * 1024);
  assert.doesNotMatch(JSON.stringify(logs), /seat-secret|server-secret|upstreamDetail/);
});

test('DeepSeek Flash uses the configured MiniMax model ID and only the MiniMax endpoint', async t => {
  const model = 'test-flash-deployment', calls = [];
  const {origin,post} = await serve(t,{minimaxDeepSeekFlashModel:model,minimaxApiKey:'fixture-key',minimaxFetch:(url,init)=>{
    calls.push([url,init]); return json({content:[{type:'text',text:JSON.stringify(decision)}]});
  }});
  const page = await (await fetch(origin)).text();
  assert.ok(page.includes(`<meta name="benchmark-minimax-deepseek-flash-model" content="${model}">`));
  const b = browser((url,opts)=>fetch(url,{...opts,headers:{...opts.headers,Origin:origin}}),origin);
  assert.deepEqual(plain(await b.bmRequest({provider:'minimax',model,options:{max_tokens:4096}},observation)),decision);
  const [[url,init]] = calls, body = JSON.parse(init.body);
  assert.equal(url,'https://api.minimax.cn/anthropic/v1/messages'); assert.equal(init.headers['x-api-key'],'fixture-key');
  assert.equal(body.model,model); assert.equal(body.max_tokens,4096); assert.ok(!('thinking' in body || 'output_config' in body));
  assert.equal((await post('minimax',{model,observation,options:{max_tokens:4096,effort:'low'}})).status,400);
  assert.equal(calls.length,1);
  for (const value of ['', 'bad\"tag', 'fixture-key', 'MiniMax-M3.1-Flash']) {
    const other = await serve(t,{minimaxDeepSeekFlashModel:value,minimaxApiKey:'fixture-key'});
    assert.doesNotMatch(await (await fetch(other.origin)).text(),/<meta name="benchmark-minimax-deepseek-flash-model"/);
  }
});

test('MiniMax per-seat options reach only supported wire fields; invalid or extra options never dispatch', async t => {
  const sent = [];
  const {origin,post} = await serve(t,{minimaxApiKey:'test', minimaxFetch:(_url,init) => {
    sent.push(JSON.parse(init.body)); return json({content:[{type:'text',text:JSON.stringify(decision)}]});
  }});
  const b = browser((url,opts) => fetch(url,{...opts,headers:{...opts.headers,Origin:origin}}),origin);
  for (const [model, options] of [['MiniMax-M3',{max_tokens:2048,thinking:'disabled'}],['MiniMax-M4',{max_tokens:65536,effort:'xhigh'}],
    ['MiniMax-M3.1-Flash',{max_tokens:32768,effort:'max'}],['custom-model',{max_tokens:16384}]]) {
    await b.bmRequest({provider:'minimax',model,options},observation);
    const body = sent.at(-1);
    assert.equal(body.max_tokens,options.max_tokens); assert.equal(body.output_config?.effort,options.effort);
    assert.equal(body.thinking?.type,options.thinking ?? (options.effort ? 'adaptive' : undefined));
  }
  for (const options of [null, {max_tokens:131073,effort:'max'},{max_tokens:8192,effort:'none'},
    {max_tokens:8192,thinking:'disabled'}, {max_tokens:8192,effort:'low',headers:{}}, {max_tokens:'8192',effort:'high'}]) {
    assert.equal((await post('minimax',{model:'MiniMax-M4',observation,options})).status,400);
  }
  assert.equal((await post('decision',{model:'arena',observation,options:{max_tokens:8192}})).status,400);
  assert.equal(sent.length,4);
});

test('MiniMax 502 reports the failing stage to the browser without exposing upstream data or retrying', async t => {
  let respond, calls = 0;
  const {origin} = await serve(t, {minimaxApiKey:'server-secret', minimaxFetch: () => { calls++; return respond(); }});
  const b = browser((url, opts) => fetch(url, {...opts, headers:{...opts.headers, Origin:origin}}), origin);
  const cases = [
    [() => new Response('private', {status:400}), /上游返回 HTTP 400/],
    [() => { throw new TypeError('private', {cause:{code:'ENOTFOUND'}}); }, /传输中断（ENOTFOUND）/],
    [() => new Response('private'), /上游响应不是有效 JSON/],
    [() => json({base_resp:{status_code:2013,status_msg:'private'}}), /上游业务错误，错误码 2013/],
    [() => json({type:'error', error:{message:'private'}}), /上游返回错误/],
    [() => json({stop_reason:'max_tokens',content:[{type:'text',text:'private'}]}), /max_tokens 上限（本次请求 131072）/],
    [() => json({content:[{type:'thinking',thinking:'private'}]}), /未返回决策文本/],
    [() => json({content:[{type:'text',text:'private'}]}), /决策格式无效/],
  ];
  for (const [makeResponse, reason] of cases) {
    respond = makeResponse;
    await assert.rejects(b.bmRequest({provider:'minimax', model:'MiniMax-M4'}, observation), err => {
      assert.match(err.message, /评测接口 HTTP 502/); assert.match(err.message, reason);
      assert.doesNotMatch(err.message, /private|server-secret/); return true;
    });
  }
  assert.equal(calls, cases.length);
});

test('MiniMax accepts a single fenced decision and reports schema errors without guessing or retrying', async t => {
  let text, stop_reason = 'end_turn', calls = 0;
  const {origin} = await serve(t, {minimaxApiKey:'server-secret', minimaxFetch:() => {
    calls++; return json({stop_reason, content:[{type:'thinking',thinking:'private'}, {type:'text',text}]});
  }});
  const b = browser((url,opts) => fetch(url,{...opts,headers:{...opts.headers,Origin:origin}}),origin);
  const ask = () => b.bmRequest({provider:'minimax',model:'MiniMax-M4'}, observation);
  const body = JSON.stringify(decision), fence = '```', wrapped = fence+'json\n'+body+'\n'+fence;
  const valid = [wrapped, String.fromCharCode(0xfeff)+' '+fence+'JSON\r\n'+body+'\r\n'+fence+'  ', fence+'\n'+body+'\n'+fence];
  for (text of valid) assert.deepEqual(plain(await ask()), decision);
  const invalid = [
    [wrapped+'\n'+wrapped,/单个有效的 JSON/], ['private\n'+wrapped,/单个有效的 JSON/], [body+body,/单个有效的 JSON/],
    ['[]',/顶层必须是 JSON 对象/], ['{"action":"fold"}',/缺少必填字段 amount/], ['{"amount":0}',/缺少必填字段 action/],
    ['{"action":"private","amount":0}',/action 必须是/], ['{"action":"raise","amount":"3"}',/amount 必须是非负/],
    ['{"action":"raise","amount":0}',/amount 必须大于 0/], [JSON.stringify({...decision,private:true}),/额外字段/],
    [JSON.stringify({...decision,rationale:null}),/rationale 必须是字符串/], [JSON.stringify({...decision,rationale:'x'.repeat(1001)}),/rationale 超过/],
    ['x'.repeat(4097),/决策文本超过/],
  ];
  for (const [value,reason] of invalid) {
    text = value;
    await assert.rejects(ask(), err => {
      assert.match(err.message,/HTTP 502：MiniMax 决策格式无效/); assert.match(err.message,reason);
      assert.doesNotMatch(err.message,/private|server-secret/); return true;
    });
  }
  text = wrapped; stop_reason = 'max_tokens'; await assert.rejects(ask(),/max_tokens 上限/);
  assert.equal(calls,valid.length + invalid.length + 1);
});

test('MiniMax diagnostics expose only a bounded, redacted vendor explanation to the dialog', async t => {
  let response;
  const {origin, logs} = await serve(t, {minimaxApiKey:'server-secret', minimaxFetch: () => response});
  const b = browser((url, opts) => fetch(url,{...opts, headers:{...opts.headers, Origin:origin}}), origin);
  for (const [status, body, detail] of [
    [402, {error:{type:'billing_error', message:'余额不足 server-secret'}, input:'raw-prompt'}, 'billing_error · 余额不足 [已隐藏]'],
    [429, {error:{code:'rate_limited', message:'Wait before retrying'}}, 'rate_limited · Wait before retrying'],
    [200, {base_resp:{status_code:2013, status_msg:'参数不支持'}}, '2013 · 参数不支持'],
    [402, {message:'x'.repeat(18000)}, undefined],
    [402, {content:[{type:'thinking',thinking:'private'}]}, undefined],
  ]) {
    response = new Response(JSON.stringify(body), {status, headers:{'set-cookie':'private-cookie'}});
    await assert.rejects(b.bmRequest({provider:'minimax', model:'MiniMax-M4'}, observation), err => {
      assert.equal(err.upstreamDetail, detail);
      assert.equal(err.retryable, status === 429);
      assert.doesNotMatch(err.message, /billing_error|余额不足|参数不支持|server-secret|raw-prompt/); return true;
    });
    assert.equal(logs.at(-1).exchange.response.status, status);
    assert.doesNotMatch(JSON.stringify(logs.at(-1)), /server-secret|private-cookie/);
  }
});

test('malformed, oversized and unsuccessful responses are errors, not repairs or retries', async t => {
  const { state, post } = await serve(t);
  let requests = 0;
  const b = browser(() => { requests++; return completion(state.text); });
  const invalid = ['```json\n{}\n```', '[]', '{"action":"fold"}', '{"action":"fold","amount":"0"}',
    '{"action":"raise","amount":-1}', '{"action":"call","amount":1e999}', '{"action":"all-in","amount":0}',
    '{"action":"fold","amount":0,"private":"extra"}', ' '.repeat(5000) + JSON.stringify(decision)];
  for (const text of invalid) {
    state.text = text;
    assert.equal((await post('decision', { model: 'arena', observation })).status, 502);
    await assert.rejects(b.bmRequest(local, observation), /决策/);
  }
  assert.equal(requests, invalid.length);
  await assert.rejects(browser(() => new Response('x'.repeat(300000))).bmRequest(local, observation), /过长/);
  let failures = 0;
  await assert.rejects(browser(() => { failures++; return new Response('private', { status: 429 }); }).bmRequest(local, observation),
    err => /429/.test(err.message) && !err.message.includes('private'));
  assert.equal(failures, 1);
  state.respond = opts => { opts.onDelta('x'.repeat(4100)); return { text: JSON.stringify(decision) }; };
  assert.equal((await post('decision', { model: 'arena', observation })).status, 502);
});

test('caller cancellation reaches SDK; browser timeout aborts an incomplete body', { timeout: 5000 }, async t => {
  const { state, origin } = await serve(t);
  const ctrl = new AbortController();
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  state.respond = ({ signal }) => {
    signal.addEventListener('abort', stopped.resolve, { once: true }); started.resolve();
    return stopped.promise.then(() => { throw Error('private upstream'); });
  };
  const b = browser((url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, Origin: origin } }), origin);
  const pending = b.bmRequest({ provider: 'chatgpt', model: 'arena' }, observation, ctrl.signal);
  await started.promise; ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await stopped.promise;
  await assert.rejects(browser(assert.fail).bmRequest(local, observation, ctrl.signal), { name: 'AbortError' });
  const deadline = new AbortController();
  const stalled = browser((url, { signal }) => new Response(new ReadableStream({ start(c) {
    signal.addEventListener('abort', () => c.error(signal.reason), { once: true }); queueMicrotask(() => deadline.abort());
  } })), origin, { AbortSignal: { any: signals => AbortSignal.any(signals), timeout: () => deadline.signal } });
  await assert.rejects(stalled.bmRequest(local, observation), /超时/);
});
