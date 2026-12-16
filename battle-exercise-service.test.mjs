import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { battleServer } from './battle-server.mjs';
import svc from './wechat/cloudfunctions/poker/exercise.js';
import backend from './wechat/cloudfunctions/poker/ai.js';
import router from './wechat/cloudfunctions/poker/router.js';
import auth from './wechat/cloudfunctions/poker/account.js';
import prefs from './wechat/cloudfunctions/poker/prefs.js';

const config = {seats:6,pot:'srp',hero:'btn',villain:'bb',street:'river',stack:100,mode:'single'};
const start = (overrides={}) => ({id:randomUUID(),requestId:randomUUID(),config:{...config,...overrides}});
const next = h => ({id:h.id,version:h.version,requestId:randomUUID()});
const cards = {route:'r1',sizing:'compact',heroCards:['As','Jh'],villainCards:['5d','5c'],board:['2s','3h','4c','7d','Th']};
function answer(prompt) {
  if (prompt.includes('heroCards') && prompt.includes('villainCards')) return JSON.stringify(cards);
  if (prompt.includes('"feedback"')) { assert.doesNotMatch(prompt,/5d|5c/); return '{"feedback":"测试点评"}'; }
  assert.doesNotMatch(prompt,/As|Jh/); return '{"action":"fold","amount":0}';
}
function publicOnly(h) {
  assert.doesNotMatch(JSON.stringify(h),/"5d"|"5c"|deck|villainCards|reserved|prompt|"view"|modelId|requestId/);
  assert.equal(Number.isSafeInteger(h.version),true);
}
const rejected = (p,code) => assert.rejects(p,e => e instanceof svc.ExerciseError && e.code === code);
function deferred() { let resolve; const promise = new Promise(r=>{resolve=r;}); return {promise,resolve}; }

test('desktop: protected same-origin cookie, flat views, one inference per next and no history writes',async t => {
  const prompts = [];
  const server = battleServer({history:null,client:{getSession:async()=>({sharing:true,status:'connected'}),listModels:async()=>[{slug:'test'}],
    async streamResponse({model,input}) { assert.equal(model,'test'); const prompt = input[0].content; prompts.push(prompt); return {text:answer(prompt)}; }}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookie = async () => (await fetch(url)).headers.get('set-cookie').split(';')[0];
  const a = await cookie(), b = await cookie();
  const send = async (verb,body,who=a,origin=url) => {
    const res = await fetch(url+'/api/exercise/'+verb,{method:'POST',headers:{origin,cookie:who,'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  };
  assert.equal(prompts.length,0);
  for (const mode of ['single','play']) {
    const s = start({seats:mode==='play'?9:6,mode});
    assert.equal((await send('start',s,'')).status,403);
    assert.equal((await send('start',s,a,'http://example.test')).status,403);
    assert.equal((await send('start',{...s,prompt:'freeform'})).status,400);
    const before = prompts.length, {data:h,status} = await send('start',s);
    assert.equal(status,200); publicOnly(h); assert.equal(h.phase,'hero'); assert.equal(h.version,1);
    assert.equal((await send('get',{id:h.id},b)).status,404);
    assert.deepEqual((await send('start',s)).data,h);
    const action = {...next(h),action:'bet',amount:h.legal.min};
    const {data:acted} = await send('act',action); publicOnly(acted); assert.deepEqual((await send('act',action)).data,acted);
    assert.equal(prompts.length,before+1); assert.equal((await send('act',{...action,requestId:randomUUID()})).status,409);
    assert.equal((await send('act',{...action,action:'fold'})).status,409);
    let review = acted;
    if (mode === 'play') {
      assert.equal(acted.phase,'opponent'); const step = next(acted);
      review = (await send('next',step)).data; publicOnly(review); assert.deepEqual((await send('next',step)).data,review);
    }
    assert.equal(review.phase,'review'); const {data:done} = await send('next',next(review));
    publicOnly(done); assert.equal(done.phase,'done'); assert.equal(done.feedback,'测试点评');
    assert.equal(prompts.length,before+(mode==='play'?3:2));
  }
});

test('shared journal: concurrent duplicates, conflicting intent, caps, expiration and uncertain dispatch',async () => {
  const entered = deferred(), release = deferred(); let now = 0, calls = 0;
  const exercise = svc.createExercise({store:svc.memoryStore(),clock:()=>now,model:async () => {
    calls++; entered.resolve(); await release.promise; return 'malformed';
  }});
  const s = start(), same = () => exercise('a','start',s);
  const first = same(); await entered.promise;
  const duplicate = same(); await rejected(exercise('a','start',{...s,requestId:randomUUID()}),'BUSY');
  await rejected(exercise('a','get',{id:s.id}),'PENDING'); release.resolve();
  await Promise.all([rejected(first,'OUTPUT'),rejected(duplicate,'OUTPUT')]); await rejected(same(),'OUTPUT'); assert.equal(calls,1);
  await rejected(exercise('a','start',{...s,requestId:randomUUID()}),'OUTPUT');
  await rejected(exercise('a','start',{...s,requestId:randomUUID()}),'LIMIT');
  await rejected(exercise('a','start',{...s,requestId:randomUUID()}),'LIMIT'); assert.equal(calls,3);
  now += 7200001; await rejected(same(),'EXPIRED');
  const lost = svc.createExercise({store:svc.memoryStore(),model:async()=>{calls++; throw new svc.ExerciseError('UNCERTAIN');}});
  for (const req of [s,s,{...s,requestId:randomUUID()}]) await rejected(lost('a','start',req),'UNCERTAIN');
  assert.equal(calls,4);
});

test('desktop store retains the exact model result across an uncertain final session write',async () => {
  const store = svc.memoryStore(), transaction = store.transaction.bind(store);
  let writes = 0, calls = 0;
  store.transaction = (owner,id,now,change) => transaction(owner,id,now,row => {
    const transition = change(row);
    if (transition.write && ++writes === 2) throw Error('private publication error');
    return transition;
  });
  const run = svc.createExercise({store,model:async (_owner,prompt)=>{calls++; return answer(prompt);}}), s = start();
  await rejected(run('a','start',s),'PENDING');
  await rejected(run('a','start',{...s,requestId:randomUUID()}),'BUSY');
  const result = await run('a','start',s);
  assert.equal(result.version,1); publicOnly(result); assert.equal(calls,1);
});

// Stage transaction writes; fail a selected publication *after* the vendor result
// is cached to exercise recovery across independent cloud-function invocations.
function database() {
  const rows = new Map(); let lock = Promise.resolve();
  const db = {rows}, coll = (name,writes) => ({doc(id) {
    const key = `${name}/${id}`;
    return {get:async()=>({data:structuredClone(writes.get(key) || rows.get(key) || null)}),
      async set({data}) {
        if (db.failPublish && name==='poker_exercises' && data.json && JSON.parse(data.json).state) {
          db.failPublish = false; throw Error('private storage fault');
        }
        writes.set(key,structuredClone(data));
      },async update({data}) {
        if (db.failModelCache && name==='poker_ai_ops') { db.failModelCache=false; throw Error('private cache fault'); }
        writes.set(key,{...rows.get(key),...data});
      }};
  }});
  db.collection = name => coll(name,rows);
  db.runTransaction = fn => {
    const job = lock.then(async () => {
      const staged = new Map(), value = await fn({collection:name=>coll(name,staged)});
      for (const [k,v] of staged) rows.set(k,v); return value;
    });
    lock = job.catch(()=>{}); return job;
  };
  return db;
}

test('WeChat exercise: missing journal collection is actionable; an ambiguous transaction keeps its intent', async t => {
  const db = database(), transaction = db.runTransaction;
  const run = svc.cloudExercise(db,assert.fail), body = {...start(),config:{stage:1}};
  const log = t.mock.method(console,'warn',()=>{});
  for (const cause of [{errCode:-502005},{code:'DATABASE_COLLECTION_NOT_EXIST'},{errCode:-1}]) {
    db.runTransaction = async () => { throw Object.assign(Error('private database detail'),cause); };
    await assert.rejects(run('wx_a','start',body),e => {
      assert.equal(e.retry,'same');
      assert.equal(e.code,cause.errCode === -1 ? 'PENDING' : 'STORAGE_SETUP');
      assert.match(e.message,cause.errCode === -1 ? /本页点击重试/ : /poker_exercises/);
      assert.doesNotMatch(e.message,/private database detail/);
      return true;
    });
  }
  assert.deepEqual(log.mock.calls.map(c => c.arguments),[['POKER_EXERCISE_STORAGE','poker_exercises',-1]]);
  assert.equal(db.rows.size,0);
  db.runTransaction = transaction;
  const hand = await run('wx_a','start',body);
  assert.equal(hand.phase,'hero');
  assert.deepEqual(await run('wx_a','start',body),hand);
});

test('protected WeChat route, durable quota dedup across ambiguous publication and cross-device retries',async t => {
  const db = database(), owner = 'wx_a', token = 'a'.repeat(48);
  const cred = {token,account:auth.accountTag(owner)};
  db.rows.set('poker_sessions/'+prefs.hash('session:'+token),{owner,expiresAt:new Date(Date.now()+500000)});
  const old = {key:process.env.MINIMAX_API_KEY,limit:process.env.POKER_AI_DAILY_LIMIT,endpoint:process.env.MINIMAX_ENDPOINT};
  Object.assign(process.env,{MINIMAX_API_KEY:'test-only',POKER_AI_DAILY_LIMIT:'2'}); delete process.env.MINIMAX_ENDPOINT;
  t.after(()=>{ for (const [k,v] of Object.entries({MINIMAX_API_KEY:old.key,POKER_AI_DAILY_LIMIT:old.limit,MINIMAX_ENDPOINT:old.endpoint})) {
    if (v===undefined) delete process.env[k]; else process.env[k]=v;
  }});
  const entered = deferred(), release = deferred();
  const vendor = t.mock.method(globalThis,'fetch',async (_,opt)=>{
    entered.resolve(); await release.promise;
    const prompt = JSON.parse(opt.body).messages[0].content;
    return Response.json({stop_reason:'end_turn',content:[{type:'text',text:answer(prompt)}]});
  });
  const route = (r,input,credentials=cred,openid=owner) => router.dispatch({db,openid,ai:backend.ai,history:()=>assert.fail('history write')}, {route:r,input,...credentials});
  const s = start();
  await assert.rejects(route('exercise-start',s,{}),{status:401});
  await assert.rejects(route('exercise-start',s,cred,'wx_b'),{status:401});
  await assert.rejects(route('ai',{kind:'exercise',prompt:'freeform'}),{status:410});
  await rejected(route('exercise-start',{...s,config:{...s.config,prompt:'freeform'}}),'INPUT');
  assert.equal(vendor.mock.callCount(),0);
  const one = route('exercise-start',s); await entered.promise;
  await rejected(route('exercise-start',s),'PENDING');
  await rejected(route('exercise-start',{...s,requestId:randomUUID()}),'BUSY');
  db.failPublish = true; release.resolve(); await rejected(one,'PENDING');
  const h = await route('exercise-start',s); publicOnly(h); assert.equal(h.version,1); assert.equal(vendor.mock.callCount(),1);
  const btoken = 'b'.repeat(48); db.rows.set('poker_sessions/'+prefs.hash('session:'+btoken),{owner:'wx_b',expiresAt:new Date(Date.now()+500000)});
  await rejected(route('exercise-get',{id:h.id},{token:btoken,account:auth.accountTag('wx_b')},'wx_b'),'MISSING');
  const played = await route('exercise-act',{...next(h),action:'check',amount:0});
  const step = next(played), done = await route('exercise-next',step); assert.equal(done.phase,'done');
  assert.deepEqual(await route('exercise-next',step),done); assert.deepEqual(await route('exercise-get',{id:s.id}),done);
  const fresh = start(); await rejected(route('exercise-start',fresh),'QUOTA'); await rejected(route('exercise-start',fresh),'QUOTA');
  const records = [...db.rows]; assert.equal(records.filter(([k])=>k.startsWith('poker_ai_ops/')).length,2);
  assert.equal(records.find(([k])=>k.startsWith('poker_ai_quota/'))[1].count,2); assert.equal(vendor.mock.callCount(),2);
  assert(records.every(([k])=>/^poker_(exercises|ai_ops|ai_quota|sessions)\//.test(k)));

  process.env.POKER_AI_DAILY_LIMIT='5';
  const orphan = start(); db.failModelCache = true;
  await rejected(route('exercise-start',orphan),'PENDING');
  await rejected(route('exercise-start',orphan),'PENDING');
  await rejected(route('exercise-start',{...orphan,requestId:randomUUID()}),'BUSY');
  const reservation = [...db.rows].find(([k,v])=>k.startsWith('poker_ai_ops/') && v.state === 'pending')[1];
  reservation.reservedAt -= 120000;
  await rejected(route('exercise-start',orphan),'UNCERTAIN');
  await rejected(route('exercise-start',{...orphan,requestId:randomUUID()}),'UNCERTAIN');
  assert.equal(vendor.mock.callCount(),3);
  vendor.mock.mockImplementation(async () => { throw Error('private socket failure'); });
  const lost = start(); await rejected(route('exercise-start',lost),'UNCERTAIN');
  await rejected(route('exercise-start',lost),'UNCERTAIN'); assert.equal(vendor.mock.callCount(),4);
});
