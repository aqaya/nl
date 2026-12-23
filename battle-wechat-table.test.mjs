import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempSync, cpSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {table} from './wechat/cloudfunctions/poker/table.js';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import {unpackStats} from './wechat/cloudfunctions/poker/stats.js';
import {drainCoach} from './wechat/cloudfunctions/poker/coach-worker.js';
import {history,saveFeedback} from './wechat/cloudfunctions/poker/history.js';
import {id} from './wechat/cloudfunctions/poker/history-validation.js';
import {hash,docId} from './wechat/cloudfunctions/poker/prefs.js';
import engine from './wechat/miniprogram/lib/arena.js';
import {localDecision} from './wechat/miniprogram/lib/arena-policy.js';

// Isolate the deployment from any credentials/quota in the developer's shell.
// Tests opt into the model by setting a positive quota; f.ai never uses the network.
test.beforeEach(t => {
  for (const [key,value] of Object.entries({MINIMAX_API_KEY:'test-only',MINIMAX_ENDPOINT:'https://api.minimax.cn/anthropic/v1/messages',POKER_AI_DAILY_LIMIT:'0'})) {
    const previous=process.env[key]; process.env[key]=value;
    t.after(()=>{if (previous===undefined) delete process.env[key]; else process.env[key]=previous;});
  }
});

// wx-style document envelopes/collection.add(_id), missing document errors,
// atomic commit/rollback and SDK transaction callback replay. No SDK credentials.
function fixture() {
  const rows = new Map(); let lock = Promise.resolve(), inTx = false;
  function collection(store, name) {
    const key = id => `${name}/${id}`;
    return {doc:k => ({
      async get() {
        if (!store.has(key(k))) throw Object.assign(Error('no document'),{code:'DATABASE_DOCUMENT_NOT_EXIST'});
        return {data:structuredClone(store.get(key(k)))};
      },
      async set({data}) { assert.ok(!Object.hasOwn(data,'_id')); store.set(key(k),structuredClone({...data,_id:k})); },
      async update({data}) { assert.ok(store.has(key(k))); Object.assign(store.get(key(k)),structuredClone(data)); },
    }), async add({data}) {
      if (store.has(key(data._id))) throw Error('duplicate');
      store.set(key(data._id),structuredClone(data));
    }, where(filter) {
      let list = [...store.entries()].filter(([k])=>k.startsWith(name+'/')).map(([,v])=>v).filter(v=>Object.entries(filter).every(([k,match])=>
        match?.in ? match.in.includes(v[k]) : match?.lte !== undefined ? v[k]<=match.lte : match?.gt ? v[k]>match.gt : v[k]===match));
      return {field(){list=list.map(({_id})=>({_id}));return this;},orderBy(k) {list.sort((a,b)=>String(a[k]).localeCompare(String(b[k])));return this;},limit(n) {list=list.slice(0,n);return this;},async get(){return {data:structuredClone(list)};}};
    }};
  }
  const db = {collection:n=>collection(rows,n),command:{in:xs=>({in:xs}),gt:k=>({gt:k}),lte:k=>({lte:k})},runTransaction(fn) {
    const run = lock.then(async () => {
      inTx = true;
      try {
        // Throw away the first attempt, as if CloudBase reported a conflict.
        const attempt = async () => { const writes = structuredClone(rows); return {writes, result:await fn({collection:n=>collection(writes,n)})}; };
        await attempt();
        const {writes,result} = await attempt();
        // The only concurrent out-of-transaction operations write feedback/AI/history.
        for (const [k,v] of writes) if (k.startsWith('poker_live/')) rows.set(k,v);
        return result;
      } finally { inTx = false; }
    });
    lock = run.catch(()=>{}); return run;
  }};
  const f = {db, rows, openid:'server-owner', calls:[], saved:[], get inTx(){return inTx;}};
  f.history = async (...args) => { assert.equal(inTx,false); assert.equal(args[2],'save'); assert.ok(args[3].endedAt); f.saved.push(structuredClone(args[3])); return history(...args); };
  f.ai = async () => {throw Error('model disabled');};
  f.legacyPreference = enabled => db.collection('poker_prefs').doc(docId('ai',f.openid)).set({data:{owner:f.openid,value:{enabled,provider:'minimax',model:'MiniMax-M3'}}});
  f.call = (route,input={})=>table(f,route,input);
  f.get = ()=>f.call('table-get');
  f.start = (mode='utg',version='')=>f.call('table-start',start(mode,version));
  f.private = ()=>JSON.parse(rows.get('poker_live/'+hash('table:'+f.openid)).json);
  return f;
}
const start = (seatMode,version='') => ({requestId:randomUUID(),version,stack:25,seatMode});
const cmd = (v, plus={}) => ({version:v.version,handId:v.hand.handId,requestId:randomUUID(),...plus});
function safe(v) {
  assert.deepEqual(Object.keys(v).sort(),['hand','version']);
  assert.ok(id(v.version));
  const h=v.hand;
  for (const s of h.seats) assert.equal(s.holeCards.length,s.pos===h.heroPos?2:0);
  assert.doesNotMatch(JSON.stringify(h),/"(?:initial|deck|decisionId|requestId|prompt|rationale|comment|pendingArchive|localFeedback)":/);
  if (h.result) assert.ok(!h.result.seats);
}

test('shared engine is byte-current and works with just the function deployment directory', t=>{
  execFileSync(process.execPath,[fileURLToPath(new URL('./wechat/build-table.mjs',import.meta.url)),'--check']);
  const dir=mkdtempSync(join(tmpdir(),'poker-table-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(new URL('./wechat/cloudfunctions/poker/',import.meta.url),dir,{recursive:true,filter:p=>!p.endsWith('node_modules')});
  execFileSync(process.execPath,['-e',"if (typeof require('./table').table !== 'function') process.exit(1)"],{cwd:dir});
});
test('strict input, trusted deal, public view, legacy isolation, rotation and no hand replacement',async t=>{
  const f=fixture(), legacy=hash('live:'+f.openid); f.rows.set('poker_live/'+legacy,{json:'never load or overwrite'});
  assert.deepEqual(await f.get(),{version:'',hand:null});
  for (const bad of [{seatMode:'UTG'},{stack:1},{requestId:'1'},{version:2},{deck:[]},{owner:'other'}])
    await assert.rejects(f.call('table-start',{...start('utg'),...bad}),{status:400});
  t.mock.method(Math,'random',()=>{throw Error('insecure randomness');});
  const req=start('sequential'), v=await f.call('table-start',req); safe(v);
  assert.deepEqual(await f.call('table-start',req),v);
  await assert.rejects(f.call('table-start',{...req,stack:100}),{status:409});
  await assert.rejects(f.start('utg',v.version),{status:409});
  await assert.rejects(f.call('table-end',{...cmd(v),handId:randomUUID()}),{status:409});
  const h=f.private(); assert.equal(new Set(h.deck.concat(...h.seats.map(s=>s.holeCards))).size,52);
  assert.deepEqual(await table({...f,openid:'another'},'table-get',{}),{version:'',hand:null});
  assert.deepEqual(f.saved,[]);
  const end=await f.call('table-end',cmd(v)); safe(end); assert.deepEqual(end.hand.board,[]);
  assert.deepEqual(await f.get(),end); assert.equal(f.saved.length,1);
  assert.equal(f.saved[0].reason,engine.RESIGN); assert.equal(f.saved[0].actions.length,0);
  const {hand:replay}=await history(f.db,f.openid,'get',{handId:h.handId});
  assert.deepEqual(replay.seats.map(s=>s.holeCards),h.seats.map(s=>s.holeCards)); assert.deepEqual(replay.initial,h.initial);
  const next=await f.start('sequential',end.version);
  assert.equal(next.hand.heroPos,engine.POS[(engine.POS.indexOf(h.heroPos)+5)%6]);
  assert.notEqual(next.hand.handId,h.handId); assert.equal(f.rows.get('poker_live/'+legacy).json,'never load or overwrite');
});
test('deadlines use the server clock, one card per hand and an idempotent no-op poll',async t=>{
  let now=1700000000000; t.mock.method(Date,'now',()=>now);
  const f=fixture(), v=await f.start(), early=cmd(v);
  const dealtAt=now;
  assert.equal(f.private().lastPlayerActionAt,dealtAt);
  assert.equal(v.hand.deadline,now+30000);
  assert.deepEqual(await f.call('table-next',early),v);
  now+=31000; assert.deepEqual(await f.call('table-next',early),v);
  const extended=await f.call('table-next',cmd(v)); assert.notEqual(v.version,extended.version); assert.equal(extended.hand.timeCardUsed,true);
  assert.equal(extended.hand.deadline,v.hand.deadline+60000); assert.equal(extended.hand.actions.length,0);
  assert.equal(f.private().lastPlayerActionAt,dealtAt);
  now=extended.hand.deadline;
  const timed=await f.call('table-act',cmd(extended,{action:'raise',amount:2}));
  assert.equal(timed.hand.actions[0].action,'fold'); assert.equal(timed.hand.actions[0].source,'玩家超时');
  assert.equal(timed.hand.timeCardUsed,true); assert.equal(timed.hand.actor,'hj'); assert.deepEqual(f.saved,[]);
  assert.equal(f.private().lastPlayerActionAt,dealtAt);
  await assert.rejects(f.call('table-act',cmd(timed,{action:'call',amount:0})),{status:409});
});
test('resume measures inactivity from the accepted player move, never polls, retries or bots',async t=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  let now=Date.now(); t.mock.method(Date,'now',()=>now);
  const f=fixture(), v=await f.start(), dealtAt=now;
  f.ai=t.mock.fn(async()=>({action:'call',amount:0}));
  now+=10000;
  assert.deepEqual(await f.call('table-next',cmd(v)),v);
  await assert.rejects(f.call('table-act',cmd(v,{action:'check',amount:0})),{status:400});
  assert.equal(f.private().lastPlayerActionAt,dealtAt);
  const move=cmd(v,{action:'call',amount:0}), playerAt=now, w=await f.call('table-act',move);
  assert.equal(f.private().lastPlayerActionAt,playerAt);
  now+=1000;
  assert.deepEqual(await f.call('table-resume',cmd(w)),w); // active bot: no inference
  assert.equal(f.ai.mock.callCount(),0);
  const x=await f.call('table-next',cmd(w)); assert.equal(f.ai.mock.callCount(),1);
  assert.deepEqual(await f.call('table-act',move),x);
  now=playerAt+300000;
  const boundary=cmd(x);
  assert.deepEqual(await f.get(),x);
  assert.deepEqual(await f.call('table-resume',boundary),x);
  assert.equal(f.private().lastPlayerActionAt,playerAt);
  now++;
  assert.deepEqual(await f.call('table-resume',boundary),x); // no-op receipt survives expiry
  const end=await f.call('table-resume',cmd(x)); safe(end);
  assert.equal(end.hand.handId,x.hand.handId); assert.equal(end.hand.result.reason,engine.RESIGN);
  assert.notEqual(end.version,x.version); assert.deepEqual(end.hand.actions,x.hand.actions);
  assert.equal(end.hand.deadline,0); assert.equal(f.saved.length,1); assert.equal(f.ai.mock.callCount(),1);
});
test('resume uses the legacy ISO deal time and does not time out an overdue hero turn at five minutes',async t=>{
  const f=fixture(), v=await f.start(), h=f.private();
  delete h.lastPlayerActionAt;
  f.rows.get('poker_live/'+hash('table:'+f.openid)).json=JSON.stringify(h);
  let now=Date.parse(h.startedAt)+300000; t.mock.method(Date,'now',()=>now);
  assert.deepEqual(await f.call('table-resume',cmd(v)),v); assert.deepEqual(f.private(),h);
  now++;
  const end=await f.call('table-resume',cmd(v));
  assert.deepEqual(end.hand.actions,[]); assert.equal(end.hand.result.reason,engine.RESIGN);
  assert.equal(f.saved.length,1);
});
test('router resume validates identity and guards, repairs pending archival, and rejects receipts on replacement hands',async t=>{
  let now=Date.now(); t.mock.method(Date,'now',()=>now);
  const f=fixture(), v=await f.start(), req=cmd(v), route='table-resume';
  const {account,token}=await dispatch(f,{route:'login',input:{code:'test'}});
  const send=input=>dispatch(f,{route,account,token,input});
  await assert.rejects(dispatch(f,{route,account,input:req}),{status:401});
  for (const patch of [{lastPlayerActionAt:now},{requestId:'bad'},{handId:undefined},{version:1}])
    await assert.rejects(send({...req,...patch}),{status:400});
  now+=300001;
  for (const patch of [{version:randomUUID()},{handId:randomUUID()}])
    await assert.rejects(send({...req,...patch}),{status:409});
  assert.deepEqual(await f.get(),v);
  const publish=f.history; f.history=async()=>({saved:false});
  await assert.rejects(send(req),{status:503});
  const settled=await f.get(); assert.equal(settled.hand.result.reason,engine.RESIGN);
  await assert.rejects(f.start('utg',settled.version),{status:503});
  f.history=publish;
  assert.deepEqual(await send(req),settled);
  assert.deepEqual(await send(cmd(settled)),settled);
  assert.deepEqual(await send(req),settled);
  assert.equal(f.saved.length,1);
  const {hand}=await history(f.db,f.openid,'get',{handId:req.handId});
  assert.equal(hand.reason,engine.RESIGN); assert.deepEqual(hand.actions,[]);
  const fresh=await f.start('utg',settled.version); now+=300001;
  await assert.rejects(send(req),{status:409});
  await assert.rejects(send({...cmd(fresh),requestId:req.requestId}),{status:409});
  assert.deepEqual(await f.get(),fresh); assert.equal(f.saved.length,1);
});
test('manual hero fold advances normally and stays coachable after a spectator quick fold',async()=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  const f=fixture(), v=await f.start('utg'), req=cmd(v,{action:'fold',amount:0});
  const turn=await f.call('table-act',req);
  assert.equal(turn.hand.actor,'hj'); assert.equal(turn.hand.result,null); assert.deepEqual(f.saved,[]);
  assert.deepEqual(await f.call('table-act',req),turn);
  const quick=cmd(turn), end=await f.call('table-quick-fold',quick), {hand:h}=end;
  safe(end);
  assert.equal(h.actor,null); assert.equal(h.deadline,0); assert.deepEqual(h.board,[]);
  assert.equal(h.actions.length,1);
  const [step]=h.actions;
  assert.equal(step.pos,'utg'); assert.equal(step.action,'fold'); assert.equal(step.source,'玩家');
  assert.equal(h.result.pot,1.5); assert.deepEqual(h.result.winners,['bb']);
  assert.deepEqual(h.result.payouts,{bb:1.5}); assert.equal(h.seats.find(s=>s.pos==='bb').stack,25.5);

  assert.deepEqual(await f.call('table-quick-fold',quick),end);
  assert.deepEqual(await f.get(),end); assert.equal(f.saved.length,1);
  const replay=()=>history(f.db,f.openid,'get',{handId:v.hand.handId});
  const {hand,feedback}=await replay();
  assert.equal(hand.actions.length,1); assert.deepEqual(feedback,[]);
  const {requestId,...archivedStep}=hand.actions[0];
  assert.deepEqual(archivedStep,step); assert.ok(id(requestId)); assert.notEqual(requestId,req.requestId);

  const jobs=[];
  await drainCoach(f.db,async(db,owner,job)=>{
    jobs.push(job);
    await saveFeedback(db,owner,{...job,status:'ok',comment:'fold reviewed'});
  });
  const ref={handId:hand.handId,seq:step.seq,requestId,kind:'coach'};
  assert.equal(jobs.length,1);
  const {prompt,...jobRef}=jobs[0];
  assert.deepEqual(jobRef,ref); assert.deepEqual(JSON.parse(prompt).actual,{action:'fold',amount:0});
  assert.deepEqual((await replay()).feedback,[{...ref,status:'ok',comment:'fold reviewed',rationale:''}]);
});
test('router quick fold on hero turn archives a zero-step replay with no feedback or statistical opportunity',async()=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  const f=fixture(), v=await f.start('utg'), req=cmd(v), route='table-quick-fold';
  const {account,token}=await dispatch(f,{route:'login',input:{code:'test'}});
  const send=input=>dispatch(f,{account,token,route,input});
  await assert.rejects(dispatch(f,{account,route,input:req}),{status:401});
  for (const patch of [{action:'fold'},{requestId:'bad'},{handId:undefined}])
    await assert.rejects(send({...req,...patch}),{status:400});
  for (const patch of [{handId:randomUUID()},{version:randomUUID()}])
    await assert.rejects(send({...req,...patch}),{status:409});
  const end=await send(req); safe(end);
  assert.equal(engine.QUICK_FOLD,'快捷弃牌并开始下一局'); assert.equal(end.hand.result.reason,engine.QUICK_FOLD);
  assert.equal(end.hand.seats.find(s=>s.pos==='utg').folded,true);
  assert.deepEqual(end.hand.result.payouts,{bb:1.5}); assert.deepEqual(end.hand.actions,[]);
  assert.deepEqual(await send(req),end); assert.equal(f.saved.length,1);
  await assert.rejects(f.call('table-end',req),{status:409});
  await assert.rejects(send(cmd(end)),{status:409});
  const {hand,feedback}=await history(f.db,f.openid,'get',{handId:req.handId});
  assert.equal(hand.reason,engine.QUICK_FOLD); assert.deepEqual(hand.actions,[]); assert.deepEqual(feedback,[]);
  assert.ok(![...f.rows.values()].some(r=>r.coachQueue));
  const archived=[...f.rows.values()].find(r=>r.handKey && r.stats);
  assert.deepEqual(archived.trace,{});
  for (const count of Object.values(unpackStats(archived.stats))) assert.deepEqual(count,{hits:0,opportunities:0});
});
test('quick fold on the flop credits the preflop aggressor, without inventing a response to the bet',async()=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  const f=fixture(); let v=await f.start('bb');
  f.ai=async(_db,_owner,job)=>({action:job.seq===1?'raise':'fold',amount:job.seq===1?4:0});
  while(v.hand.actor!=='bb') v=await f.call('table-next',cmd(v));
  v=await f.call('table-act',cmd(v,{action:'call',amount:0}));
  assert.equal(v.hand.street,'flop'); assert.equal(v.hand.actor,'bb');
  const end=await f.call('table-quick-fold',cmd(v)), {result}=end.hand;
  assert.deepEqual(result.payouts,{utg:8.5}); assert.equal(result.net,-4);
  assert.deepEqual(end.hand.board,v.hand.board); assert.deepEqual(end.hand.actions,v.hand.actions);
  const {hand}=await history(f.db,f.openid,'get',{handId:v.hand.handId});
  assert.deepEqual(hand.actions.map(a=>a.action),['raise','fold','fold','fold','fold','call']);
});
test('only legal hero moves commit; concurrent conflicting commands cannot double-act',async()=>{
  const f=fixture(), v=await f.start();
  for (const [action,amount] of [['bet',2],['check',0],['call',2],['raise',1.9],['raise',25.1],['raise',2.01],['raise',Infinity],['size',2]])
    await assert.rejects(f.call('table-act',cmd(v,{action,amount})),{status:400});
  const a=cmd(v,{action:'call',amount:0}), b=cmd(v,{action:'raise',amount:2});
  const both=await Promise.allSettled([f.call('table-act',a),f.call('table-act',b)]);
  assert.equal(both.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(both.find(x=>x.status==='rejected').reason.status,409);
  const next=await f.get(); safe(next); assert.equal(next.hand.actions.length,1);
  const winner=both[0].status==='fulfilled'?a:b;
  assert.deepEqual(await f.call('table-act',winner),next);
  await assert.rejects(f.call('table-end',{...cmd(next),requestId:winner.requestId}),{status:409});
});
test('cloud policy plays without a model; a normal fold-down/showdown publishes a complete replay and private feedback',async()=>{
  const f=fixture(); await f.legacyPreference(true);
  let calls=0; f.ai=async()=>{calls++;throw Error();};
  let v=await f.start('bb');
  while (!v.hand.result) {
    assert.ok(v.hand.actions.length<100);
    const h=f.private(), ctx=engine.perspective(h), hero=h.actor===h.heroPos;
    const request=hero ? {action:ctx.limits.call?'call':'check',amount:0} : localDecision(ctx);
    const expected=engine.legalAction(request,ctx.limits,h.highBet);
    v=await f.call(hero?'table-act':'table-next',cmd(v,hero?request:{})); safe(v);
    const step=v.hand.actions.at(-1); assert.deepEqual({action:step.action,amount:step.amount},expected);
  }
  assert.equal(calls,0); assert.equal(f.saved.length,1); assert.equal(v.hand.deadline,0);
  assert.ok(Math.abs(v.hand.seats.reduce((n,s)=>n+s.stack,0)-150)<1e-8);
  const {hand,feedback}=await history(f.db,f.openid,'get',{handId:v.hand.handId});
  assert.equal(feedback.length,hand.actions.length);
  for (const a of hand.actions) assert.ok(feedback.some(n=>n.seq===a.seq && n.requestId===a.requestId && n.rationale));
});
test('slow bot decisions do not extend hero turns or reserve time for queued coaching',async t=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  let now=1700000000000;
  t.mock.method(Date,'now',()=>now);
  const f=fixture();
  f.ai=async()=>{now+=49000;return {action:'call',amount:0};};
  let v=await f.start('hj');
  v=await f.call('table-next',cmd(v));
  assert.equal(v.hand.actions[0].source,'云端模型');
  assert.equal(v.hand.deadline-now,30000);
  v=await f.call('table-act',cmd(v,{action:'call',amount:0}));
  assert.equal(v.hand.deadline-now,60000);
  v=await f.call('table-next',cmd(v));
  assert.equal(v.hand.actions[2].source,'云端模型');
});
for (const user of ['new','legacy opt-out']) test(`${user}: configured decision/coach use pre-action perspective and internal IDs; retries cannot buy another move`,async()=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  const f=fixture(); if (user==='legacy opt-out') await f.legacyPreference(false);
  f.ai=async (db,owner,input)=>{assert.equal(f.inTx,false);assert.equal(db,f.db);assert.equal(owner,f.openid);f.calls.push(input);return {action:'call',amount:0,rationale:'PRIVATE',comment:'PRIVATE'};};
  const v=await f.start('hj'), pre=f.private(), bot=cmd(v), w=await f.call('table-next',bot);
  assert.equal(w.hand.actions[0].source,'云端模型');
  assert.equal(w.hand.actor,'hj'); assert.deepEqual(await f.call('table-next',bot),w);
  const turn=f.private(), hero=cmd(w,{action:'call',amount:0}), x=await f.call('table-act',hero);
  assert.deepEqual(await f.call('table-act',hero),x); assert.equal(f.calls.length,1);
  await drainCoach(f.db,f.ai); await drainCoach(f.db,f.ai); assert.equal(f.calls.length,2);
  const [d,c]=f.calls; assert.deepEqual(JSON.parse(d.prompt),engine.perspective(pre));
  assert.deepEqual(JSON.parse(c.prompt),{perspective:engine.perspective(turn),actual:{action:'call',amount:1}});
  for (const [i,job] of f.calls.entries()) {
    assert.equal(Object.hasOwn(job,'provider'),false); assert.equal(Object.hasOwn(job,'model'),false);
    assert.equal(job.kind,['decision','coach'][i]); assert.equal(job.handId,pre.handId); assert.equal(job.seq,i+1);
    assert.ok(id(job.requestId)); assert.equal(job.requestId,f.private().actions[i].requestId);
    assert.ok(![hero.requestId,bot.requestId].includes(job.requestId));
  }
  safe(x); assert.doesNotMatch(JSON.stringify(x),/PRIVATE/);
});
// The fixture re-runs each transaction callback before committing. Capture the
// transaction state as well as the complete arguments (no private diagnostics).
function fallbackWarnings(t, f) {
  const entries=[];
  for (const level of ['warn','info','log','error'])
    t.mock.method(console,level,(...args)=>entries.push({level,inTx:f.inTx,committedSteps:f.private().actions.length,args}));
  return reason=>assert.deepEqual(entries,[{level:'warn',inTx:false,committedSteps:1,args:['POKER_AI_FALLBACK',reason]}]);
}
for (const reason of ['KEY_MISSING','LIMIT_DISABLED','TURN_EXPIRED']) test(`decision: ${reason} logs once and skips inference`,async t=>{
  if (reason!=='LIMIT_DISABLED') process.env.POKER_AI_DAILY_LIMIT='5';
  if (reason==='KEY_MISSING') delete process.env.MINIMAX_API_KEY;
  let now=1700000000000; t.mock.method(Date,'now',()=>now);
  const f=fixture(), check=fallbackWarnings(t,f);
  f.ai=t.mock.fn(f.ai);
  const v=await f.start('bb'), req=cmd(v);
  if (reason==='TURN_EXPIRED') now=v.hand.deadline;
  const next=await f.call('table-next',req);
  assert.equal(next.hand.actions[0].source,'云端策略');
  check(reason);
  assert.deepEqual(await f.call('table-next',req),next);
  check(reason); assert.equal(f.ai.mock.callCount(),0);
});
for (const [code,reason] of [['AI_QUOTA','AI_QUOTA'],['AI_TIMEOUT','AI_TIMEOUT'],['private vendor code','AI_UNAVAILABLE']])
  test(`rejected decision plays the rule move once and logs ${reason}`,async t=>{
  process.env.POKER_AI_DAILY_LIMIT='1';
  const f=fixture(), check=fallbackWarnings(t,f); let calls=0;
  f.ai=async()=>{calls++;throw Object.assign(Error('private vendor diagnosis'),{code});};
  const v=await f.start('bb'), req=cmd(v), h=f.private(), ctx=engine.perspective(h);
  const expected=engine.legalAction(localDecision(ctx),ctx.limits,h.highBet);
  const next=await f.call('table-next',req), [step]=next.hand.actions;
  assert.equal(step.source,'云端策略'); assert.deepEqual({action:step.action,amount:step.amount},expected);
  check(reason);
  assert.deepEqual(await f.call('table-next',req),next); assert.equal(calls,1); check(reason);
});
test('a slow coach can finish after settlement and the next hand without blocking either',async()=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  const f=fixture(), v=await f.start(), move=cmd(v,{action:'call',amount:0});
  const next=await f.call('table-act',move);
  let release, entered, calls=0;
  const started=new Promise(r=>{entered=r;});
  const worker=async(db,owner,job)=>{
    calls++; entered(); await new Promise(r=>{release=r;});
    await saveFeedback(db,owner,{...job,status:'ok',comment:'晚到点评'});
  };
  const busy=drainCoach(f.db,worker); await started;
  await drainCoach(f.db,worker);
  assert.deepEqual(await f.call('table-act',move),next);
  f.ai=async()=>({action:'call',amount:0});
  const bot=await f.call('table-next',cmd(next)), end=await f.call('table-end',cmd(bot));
  const fresh=await f.start('utg',end.version);
  assert.deepEqual((await history(f.db,f.openid,'get',{handId:v.hand.handId})).feedback,[]);
  release(); await busy; await drainCoach(f.db,worker);
  const {feedback}=await history(f.db,f.openid,'get',{handId:v.hand.handId});
  assert.equal(feedback.length,1); assert.equal(feedback[0].comment,'晚到点评');
  assert.equal((await f.get()).version,fresh.version); assert.equal(calls,1);
});
test('a recovered lease rejects a stale worker update and records quota failure for the right owner',async t=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  let now=1700000000000; t.mock.method(Date,'now',()=>now);
  const f=fixture(), v=await f.start(); await f.call('table-act',cmd(v,{action:'call',amount:0}));
  let entered, release;
  const started=new Promise(r=>{entered=r;}), stale=drainCoach(f.db,async()=>{entered();await new Promise(r=>{release=r;});throw Error('late failure');});
  await started; now+=120000;
  await drainCoach(f.db,async()=>{throw Object.assign(Error(),{code:'AI_QUOTA'});});
  release(); await stale;
  const ack=[...f.rows.values()].find(r=>r.coachAttempts===2);
  assert.equal(ack.coachQueue,'unavailable'); assert.equal(ack.coach,null); assert.equal(ack.coachDue,0);
  const saved=[...f.rows.values()].filter(r=>r.kind==='coach');
  assert.equal(saved.length,1); assert.equal(saved[0].owner,f.openid); assert.equal(saved[0].requestId,f.private().actions[0].requestId);
});
test('coach retry keeps the step ID, respects backoff and expires without dispatching',async t=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  let now=1700000000000; t.mock.method(Date,'now',()=>now);
  const f=fixture(), v=await f.start(), step=await f.call('table-act',cmd(v,{action:'call',amount:0}));
  const ids=[], fail=async(_db,_owner,job)=>{ids.push(job.requestId);throw Object.assign(Error(),{code:'AI_UNAVAILABLE'});};
  await drainCoach(f.db,fail); await drainCoach(f.db,fail); assert.equal(ids.length,1);
  now+=60000; await drainCoach(f.db,fail); assert.deepEqual(ids,[ids[0],ids[0]]);
  now+=86400000; await drainCoach(f.db,fail); assert.equal(ids.length,2);
  assert.ok([...f.rows.values()].some(r=>r.coachQueue==='expired' && r.coach===null));
  assert.deepEqual(await f.get(),step);
});
for (const route of ['table-end','table-quick-fold','table-resume']) test(`in-flight inference and late feedback cannot change the archive after ${route}/new hand`,async t=>{
  process.env.POKER_AI_DAILY_LIMIT='5';
  let now=Date.now(); t.mock.method(Date,'now',()=>now);
  const f=fixture(); const v=await f.start('bb');
  let entered, release; const launched=new Promise(r=>{entered=r;});
  f.ai=async(db,owner,job)=>{
    entered(); await new Promise(r=>{release=r;});
    await saveFeedback(db,owner,{...job,status:'ok',rationale:'late inference'});
    return {action:'allin',amount:25};
  };
  const bot=f.call('table-next',cmd(v)); await launched;
  if (route==='table-resume') now+=300001;
  const end=await f.call(route,cmd(v)), fresh=await f.start('utg',end.version);
  if (route==='table-quick-fold') assert.deepEqual(end.hand.result.payouts,{utg:1.5});
  release(); await assert.rejects(bot,{status:409});
  assert.deepEqual(await f.get(),fresh); assert.equal(f.saved.length,1);
  const {hand,feedback}=await history(f.db,f.openid,'get',{handId:v.hand.handId});
  assert.deepEqual(hand.actions,[]); assert.deepEqual(feedback,[]);
});
test('archive failures retain settlement, block replacement and repair on original request or get',async()=>{
  const f=fixture(), publish=f.history; let fail=true;
  f.history=async (...args)=>{if(fail) throw Error('archive down');return publish(...args);};
  const v=await f.start(), req=cmd(v);
  await assert.rejects(f.call('table-end',req),/archive down/);
  const settled=await f.get(); safe(settled); assert.equal(settled.hand.result.reason,engine.RESIGN);
  assert.deepEqual(await f.call('table-get',{activeOnly:true}),{version:settled.version,hand:null});
  await assert.rejects(f.start('utg',settled.version),/archive down/);
  fail=false;
  assert.deepEqual(await f.call('table-get',{activeOnly:true}),{version:settled.version,hand:null});
  assert.equal(f.saved.length,1);
  assert.deepEqual(await f.call('table-end',req),settled);
  assert.deepEqual(await f.call('table-end',req),settled);
  assert.equal(f.saved.length,1); assert.notEqual((await f.start('utg',settled.version)).hand.handId,v.hand.handId);
});
