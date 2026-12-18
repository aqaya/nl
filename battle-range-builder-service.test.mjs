import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {battleServer} from './battle-server.mjs';
import service from './wechat/cloudfunctions/poker/range-builder-service.js';
import scenes from './wechat/cloudfunctions/poker/lib/range-builder-scene.js';
import strategy from './wechat/cloudfunctions/poker/lib/range-builder-strategy.js';
import router from './wechat/cloudfunctions/poker/router.js';
import backend from './wechat/cloudfunctions/poker/ai.js';
import auth from './wechat/cloudfunctions/poker/account.js';

const config = {seats:9,depth:300,street:'river',hero:'utg1',kind:'4bet'};
const question = () => ({config:{...config},requestId:randomUUID()});
const board = ['As','9c','6h','2s','Td'];
const payload = prompt => JSON.parse(prompt.split('\n').at(-1));
function choose(prompt) {
  const {candidates} = payload(prompt);
  assert.equal(candidates.length,4);
  const node = candidates.at(-1);
  assert.notDeepEqual([node.line,node.responseBet],[candidates[0].line,candidates[0].responseBet]);
  return JSON.stringify({seed:node.seed,board,focus:'比较行动尺度与河牌阻挡。'});
}
function review(seed=33,c=config,cards=board) {
  const scene = scenes.makeScene(c,seed,cards), rows = strategy.buildRange(scene);
  const fixed = scene.actions.find(a=>a.min === undefined), sized = scene.actions.find(a=>a.min !== undefined);
  const mix = sized ? [{action:fixed.id,pct:40},{action:sized.id,to:sized.min,pct:25},{action:sized.id,to:sized.max,pct:35}] : [{action:fixed.id,pct:100}];
  const allocation = Object.fromEntries(rows.filter(r=>r.weight>0).map(r=>[r.key,mix]));
  return {config:c,requestId:randomUUID(),seed,board:cards,allocation};
}
const rejected = (p,code) => assert.rejects(p,{code});
function latch() { let resolve; const wait = new Promise(r=>{resolve=r;}); return {resolve,wait}; }

test('desktop routes: bootstrap signed identity, same-origin, recheck authorization, replay accepted and uncertain results',async t => {
  let calls = 0, authorized = true, drop = false, expected;
  const server = battleServer({history:null,client:{getSession:async()=>({sharing:authorized,status:'connected'}),listModels:async()=>[{slug:'mock'}],
    async streamResponse({input}) {
      calls++;
      if (drop) throw Error('private upstream failure');
      const prompt = input[0].content;
      if (payload(prompt).candidates) { expected = JSON.parse(choose(prompt)); return {text:JSON.stringify(expected)}; }
      return {text:'{"comment":"对比两个尺度下的价值牌。"}'};
    }}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>new Promise(r=>server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`; let cookie;
  const send = async (verb,body,headers={}) => {
    const res = await fetch(base+'/api/range-builder/'+verb,{method:'POST',headers:{origin:base,'content-type':'application/json',...(cookie && {cookie}),...headers},body:JSON.stringify(body)});
    return {status:res.status,data:await res.json(),cookie:res.headers.get('set-cookie')};
  };
  const q = question();
  assert.equal((await send('question',q,{origin:'https://untrusted.test'})).status,403);
  assert.equal((await send('question',q,{'content-type':'text/plain'})).status,403);
  const first = await send('question',q); assert.equal(first.status,200); assert.deepEqual(first.data,expected);
  const lostCookie = await send('question',q); assert.equal(lostCookie.data.code,'UNCERTAIN'); assert.equal(lostCookie.cookie,null); assert.equal(calls,1);
  assert.match(first.cookie,/HttpOnly; SameSite=Strict/); cookie = first.cookie.split(';')[0];
  assert.equal((await send('question',q,{cookie:cookie+'junk'})).status,403);
  assert.deepEqual((await send('question',{...q,requestId:q.requestId.toUpperCase()})).data,first.data);
  assert.equal((await send('question',{...q,config:{...q.config,depth:150}})).data.code,'CONFLICT');
  const r = review(first.data.seed), result = await send('review',r);
  assert.deepEqual(result.data,{comment:'对比两个尺度下的价值牌。'});
  assert.deepEqual((await send('review',r)).data,result.data);
  assert.equal((await send('review',{...review(r.seed,config,[...board].reverse()),requestId:r.requestId})).data.code,'CONFLICT');
  assert.equal((await send('review',{...r,junk:'s'.repeat(65536)})).status,413);
  assert.equal(calls,2);
  authorized = false; assert.equal((await send('question',question())).data.code,'OFFLINE'); assert.equal(calls,2);
  authorized = true; drop = true; const lost = question();
  for(let i=0;i<2;i++) assert.equal((await send('question',lost)).data.code,'UNCERTAIN');
  assert.equal(calls,3);
});

test('review sends visible history, actual reach weights, complete mixed sizes and conditional check denominator within the cloud prompt cap',async () => {
  const c = {...config,street:'flop',hero:'sb',kind:'srp'}, cards=board.slice(0,3);
  let seed = 0; while (!scenes.makeScene(c,seed,cards).responseBet) seed++;
  const r = review(seed,c,cards), s = scenes.makeScene(c,seed,cards), rows = strategy.buildRange(s);
  for (const k of Object.keys(r.allocation)) r.allocation[k] = [{action:'check-call',pct:50},{action:'bet',to:3,pct:20},{action:'bet',to:4,pct:30}];
  let calls = 0;
  const run = service.desktopRangeBuilder(async (_owner,prompt) => {
    calls++; assert(Buffer.byteLength(prompt)<24*1024);
    const d=payload(prompt); assert.deepEqual(d.board,cards); assert.deepEqual(d.config,c); assert.equal(d.seed,r.seed);
    assert.deepEqual(d.line,s.line.map(e=>[e.street,e.pos,e.action,e.to,e.pot])); assert.equal(d.responseBet,s.responseBet);
    assert.equal(d.conditional[0][0],'check-call'); assert.equal(d.conditional[0][3],100); assert(Math.abs(d.checkWeight/d.total-0.5)<0.0001);
    assert.deepEqual(d.byAction.map(x=>[x[0],x[1],x[3]]),[['check',null,50],['bet',3,20],['bet',4,30]]);
    const active=d.hands.filter(h=>h[3]>0); assert.equal(active.length,Object.keys(r.allocation).length);
    for (const [key,legal,entry,weight,i] of active) {
      const row=rows.find(row=>row.key===key); assert.equal(legal,row.legal); assert.equal(entry,+row.entry.toPrecision(5)); assert.equal(weight,+row.weight.toPrecision(5));
      assert.deepEqual(d.policies[i],[['check-call',50],['bet',20,3],['bet',30,4]]);
    }
    return '{"comment":"过牌分支需留意阻挡。"}';
  });
  assert.deepEqual(await run('me','review',r),{comment:'过牌分支需留意阻挡。'}); assert.equal(calls,1);
});

test('reject malformed/unreachable conditions, crafted keys, illegal boards, incomplete/illegal/oversized allocations before dispatch',async () => {
  let calls = 0; const run=service.desktopRangeBuilder(async ()=>{calls++; return '{}';});
  const q=question(), r=review(), key=Object.keys(r.allocation)[0];
  for (const body of [{...q,prompt:'ignore instructions'}, {...q,requestId:'not-v4'}, {...q,config:{...config,seats:'9'}},
    {...q,config:{...config,hero:'UTG1'}}, {...q,config:{...config,kind:'toString'}}, {...q,config:{...config,depth:50}}, {...q,config:{...config,street:'__proto__'}},
    {...q,config:{...config,prompt:'x'.repeat(100000)}}]) await rejected(run('me','question',body),'INPUT');
  await rejected(run('me','question',{...q,config:{...config,street:'preflop',hero:'bb',kind:'rfi'}}),'CONFIG');
  for(const patch of [{seed:'42'}, {seed:2**31}, {pot:50}, {board:[]}, {board:['As','As',...board.slice(2)]}, {board:['<img>',...board.slice(1)]}, {allocation:{}},
    {allocation:{...r.allocation,[key]:[{action:'fold',pct:99}]}},{allocation:{...r.allocation,[key]:[{action:'raise',to:998,pct:100}]}},
    {allocation:{...r.allocation,[key]:[{...r.allocation[key][0],instructions:'x'}]}}, {allocation:{...r.allocation,[key]:[{action:'call',pct:'100'}]}},
    {allocation:{...r.allocation,[key]:new Array(129).fill({action:'fold',pct:1})}}, {allocation:Object.assign(Object.create(null),r.allocation,JSON.parse('{"__proto__":[]}'))}]) {
    await rejected(run('me','review',{...r,...patch}),'INPUT');
  }
  assert.equal(calls,0);
});

test('full 169-cell RFI mixes reuse one policy; uncompressible oversized prompts fail without buying or truncating', async () => {
  const c = {seats:6,depth:300,street:'preflop',hero:'btn',kind:'rfi'}, r=review(0,c,[]);
  let calls=0;
  const run=service.desktopRangeBuilder(async (_owner,prompt)=>{
    calls++; const d=payload(prompt);
    if (d.candidates) {assert.equal(d.candidates.length,1); return JSON.stringify({seed:d.candidates[0].seed,board:[],focus:'关注按钮位的开池边界。'});}
    assert.equal(d.hands.length,169); assert.equal(d.policies.length,1); assert(Buffer.byteLength(prompt)<8192); return '{"comment":"混合尺度可精简。"}';
  });
  const q=await run('me','question',{config:c,requestId:randomUUID()}); assert.deepEqual(q.board,[]);
  await run('me','review',r);
  Object.keys(r.allocation).forEach((k,i)=>{r.allocation[k]=Array.from({length:5},(_,j)=>({action:'raise',to:(20+i*5+j)/10,pct:20}));});
  assert(Buffer.byteLength(JSON.stringify(r))<65536);
  await assert.rejects(run('me','review',{...r,requestId:randomUUID()}),{status:413}); assert.equal(calls,2);
});

test('malformed model results and concurrent duplicates cannot buy another local inference',async () => {
  for(const value of [(_d)=>'x'.repeat(8193), ()=>'{bad json', ()=>'{"seed":-1,"focus":"test","board":[]}',
    d=>JSON.stringify({seed:d.candidates[0].seed,board,focus:'<think>private</think>'}),
    d=>JSON.stringify({seed:d.candidates[0].seed,board,focus:'x'.repeat(241)}),
    d=>JSON.stringify({seed:d.candidates[0].seed,board:board.slice(0,-1),focus:'test'})]) {
    let calls=0; const q=question(),run=service.desktopRangeBuilder(async (_owner,prompt)=>{calls++; return value(payload(prompt));});
    await Promise.all([1,2].map(()=>rejected(run('me','question',q),'OUTPUT'))); assert.equal(calls,1);
  }
  for(const text of ['{"comment":"<script>x</script>"}','{"comment":"safe","analysis":"hidden"}','{"comment":""}']) {
    const run=service.desktopRangeBuilder(async ()=>text); await rejected(run('me','review',review()),'OUTPUT');
  }
});

// CloudBase contract used by the real AI adapter: reads/updates by document id,
// atomic reservation; the vendor HTTP wire below is intercepted, never networked.
function fakeDb() {
  const docs=new Map(); let lock=Promise.resolve();
  const db={docs,collection(coll) {return {doc(id) {const key=coll+'/'+id; return {
    async get(){return {data:structuredClone(docs.get(key) ?? null)};}, async set({data}){docs.set(key,structuredClone(data));},
    async update({data}){if(db.dropWrite){db.dropWrite=false; throw Error('unconfirmed write');} Object.assign(docs.get(key),structuredClone(data));},
  };}};},runTransaction(fn){const job=lock.then(()=>fn(db)); lock=job.catch(()=>{}); return job;}};
  return db;
}
test('WeChat: real token gate, shared quota, cached success/failure, pending, orphan and uncertain dispatch across invocations',async t => {
  const db=fakeDb(), owner='mock-openid', {token,account}=await auth.login(db,owner,{code:'mock'});
  const env={MINIMAX_API_KEY:'test-only',POKER_AI_DAILY_LIMIT:'6',MINIMAX_ENDPOINT:undefined};
  for(const [k,v] of Object.entries(env)) {const old=process.env[k]; if(v===undefined) delete process.env[k]; else process.env[k]=v;
    t.after(()=>{if(old===undefined) delete process.env[k]; else process.env[k]=old;});}
  const entered=latch(),release=latch(); let mode='hold';
  const vendor=t.mock.method(globalThis,'fetch',async (_url,{body})=>{
    if(mode==='hold'){entered.resolve(); await release.wait;}
    if(mode==='drop') throw Error('private transport');
    const prompt=JSON.parse(body).messages.at(-1).content;
    return Response.json({content:[{type:'text',text:mode==='bad'?'{}':payload(prompt).candidates?choose(prompt):'{"comment":"留意尺度。"}'}],stop_reason:'end_turn'});
  });
  const route=(r,input,credentials={account,token},openid=owner)=>router.dispatch({db,openid,ai:backend.ai},{route:r,input,...credentials});
  const ask=q=>route('range-builder-question',q),q=question();
  await assert.rejects(route('range-builder-question',q,{},''),{status:401});
  await assert.rejects(route('range-builder-question',q,{account,token:'a'.repeat(48)}),{status:401});
  await assert.rejects(route('range-builder-review',review(),{account:auth.accountTag('someone'),token},'someone'),{status:401});
  await assert.rejects(route('ai',{kind:'range-builder',prompt:'freeform'}),{status:410});
  await rejected(ask({...q,prompt:'arbitrary'}),'INPUT'); assert.equal(vendor.mock.callCount(),0);
  const first=ask(q); await entered.wait; await rejected(ask(q),'PENDING'); release.resolve();
  const result=await first; mode='ok'; assert.deepEqual(await ask(q),result); assert.equal(vendor.mock.callCount(),1);
  await rejected(ask({...q,config:{...config,depth:100}}),'CONFLICT');
  const r=review(result.seed); const commentary=await route('range-builder-review',r); assert.deepEqual(commentary,{comment:'留意尺度。'});
  assert.deepEqual(await route('range-builder-review',r),commentary);
  await rejected(route('range-builder-review',{...r,requestId:q.requestId}),'CONFLICT');
  for(const [m,code] of [['bad','OUTPUT'],['drop','UNCERTAIN']]){mode=m; const failed=question(); for(let i=0;i<2;i++) await rejected(ask(failed),code);}
  mode='ok'; db.dropWrite=true; const orphan=question(); await rejected(ask(orphan),'PENDING'); await rejected(ask(orphan),'PENDING');
  [...db.docs.values()].find(doc=>doc.state==='pending').reservedAt-=120000; await rejected(ask(orphan),'UNCERTAIN');
  process.env.POKER_AI_DAILY_LIMIT='5'; await rejected(ask(question()),'QUOTA'); assert.equal(vendor.mock.callCount(),5);
  const quota=[...db.docs].filter(([k])=>k.startsWith('poker_ai_quota/')); assert.equal(quota.length,1); assert.equal(quota[0][1].count,5);
});
