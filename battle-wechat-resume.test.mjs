import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import {history} from './wechat/cloudfunctions/poker/history.js';

const root = new URL('./wechat/miniprogram/',import.meta.url);
const source = path => readFileSync(new URL(path,root),'utf8');
function database() {
  const rows = new Map(); let tail = Promise.resolve();
  const db = {runTransaction(fn) { const work = tail.then(() => fn(db)); tail = work.catch(() => {}); return work; },collection(name) {
    if (!rows.has(name)) rows.set(name,new Map());
    const t = rows.get(name);
    return {doc:_id => ({get:async () => ({data:structuredClone(t.get(_id) || null)}),
        set:async ({data}) => t.set(_id,structuredClone({...data,_id})),update:async ({data}) => Object.assign(t.get(_id),data),remove:async () => t.delete(_id)}),
      add:async ({data}) => t.set(data._id,structuredClone(data)),
      where:q => ({limit(n) { return {get:async () => ({data:[...t.values()].filter(r=>Object.entries(q).every(([k,v])=>r[k]===v)).slice(0,n)})}; }})};
  }};
  return db;
}
const tap = dataset => ({currentTarget:{dataset}});

// Only wx transport, storage, timers and CloudBase are simulated. A new mount gets a
// fresh service/credential cache and page instance, never a hand from the old page.
function mount(env) {
  let page; const calls=[];
  const wx={getStorageSync:k=>structuredClone(env.storage.get(k)),setStorageSync:(k,v)=>env.storage.set(k,structuredClone(v)),
    removeStorageSync:k=>env.storage.delete(k),login:({success})=>success({code:'test-code'}),reLaunch(){},
    cloud:{callFunction:async ({data})=>{
      calls.push(structuredClone(data));
      if (data.route==='table-resume' && env.beforeResume) await env.beforeResume();
      try { const reply=await dispatch({db:env.db,openid:env.owner,history,ai:()=>assert.fail('unexpected AI')},data);
        return {result:{ok:true,data:structuredClone(reply)}};
      } catch(e) {return {result:{ok:false,status:e.status,error:e.message}};}
    }}};
  const svc={exports:{}};
  new Function('module','require','wx',source('lib/service.js'))(svc,()=>({cloudEnv:'test'}),wx);
  const path='pages/arena/index.js', req=createRequire(new URL(path,root));
  vm.runInNewContext(source(path),{Page:o=>{page=o;},wx,require:p=>p.endsWith('/service') ? svc.exports : req(p),
    setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){}});
  page.setData=function(patch){Object.assign(this.data,structuredClone(patch));}; page.onLoad();
  return {page,service:svc.exports,calls};
}
function assertPublic(hand) {
  assert.ok(hand.handId);
  assert.doesNotMatch(JSON.stringify(hand),/"(?:deck|decisionId|pendingRequestId|localFeedback)":/);
  assert.equal(hand.seats.find(s=>s.pos===hand.heroPos).holeCards.length,2);
  assert.ok(hand.seats.filter(s=>s.pos!==hand.heroPos).every(s=>!s.holeCards?.length));
}

test('real arena resumes only the server projection after cold start and sends versioned actions, not snapshots',async () => {
  const env={db:database(),storage:new Map(),owner:'A'}, first=mount(env);
  await first.page.onShow(); assert.equal(first.page.data.mode,'guest'); assert.deepEqual(first.calls,[]);
  const {account}=await first.service.login();
  const stale={hand:{handId:'untrusted-old-deal'},dirty:true}, key=`poker:live:v1:${account}`;env.storage.set(key,stale);
  await first.page.onShow(); assert.equal(first.page.data.mode,'online'); assert.equal(first.page.hand,null);
  first.page.changeSeat({detail:{value:2}}); await first.page.start(); assertPublic(first.page.hand);
  const start=first.calls.at(-1); assert.equal(start.route,'table-start');
  assert.deepEqual(start.input,{version:'',requestId:start.input.requestId,stack:100,seatMode:'utg'});
  const initial=first.page.version, handId=first.page.hand.handId;
  await first.page.play(tap({turn:first.page.data.turn,action:'call'}));
  const move=first.calls.at(-1); assert.equal(move.route,'table-act');
  assert.deepEqual(move.input,{version:initial,handId,action:'call',amount:1,requestId:move.input.requestId});
  const version=first.page.version, view=structuredClone(first.page.hand);first.page.onUnload();

  const second=mount(env); assert.equal(second.service.currentTag(),'');
  await second.page.onShow(); assert.deepEqual(second.calls.map(c=>c.route),['session','table-get','table-resume']);
  const resume=second.calls.at(-1);assert.deepEqual(resume.input,{handId,version,requestId:resume.input.requestId});
  assert.equal(second.page.version,version); assert.deepEqual(second.page.hand,view);assertPublic(second.page.hand);
  await second.page.advance(); assert.equal(second.calls.at(-1).route,'table-next');
  assert.equal(second.page.hand.actions.length,2);assertPublic(second.page.hand);
  await second.page.endHand(false); assert.equal(second.calls.at(-1).route,'table-end');
  assert.ok(second.page.hand.result);assertPublic(second.page.hand);
  assert.deepEqual(env.storage.get(key),stale); assert.deepEqual([...env.storage.keys()].sort(),['poker:auth:v1',key].sort());
  const endVersion=second.page.version; second.page.onUnload();
  const idle=mount(env);await idle.page.onShow();assert.equal(idle.page.hand,null);assert.equal(idle.page.version,endVersion);
  assert.deepEqual(idle.calls.map(c=>c.route),['session','table-get']);assert.deepEqual(idle.calls[1].input,{activeOnly:true});idle.page.onUnload();
});

test('two devices returning to an expired hand settle once and only the confirmed resume starts a new hand',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const env={db:database(),storage:new Map(),owner:'A'}, first=mount(env);
  await first.service.login();await first.page.onShow();await first.page.start();
  const old=first.page.hand.handId;first.page.onUnload();now+=300001;
  let arrivals=0, release;const gate=new Promise(resolve=>{release=resolve;});
  env.beforeResume=()=>{if (++arrivals===2) release();return gate;};
  const devices=[mount(env),mount({...env,storage:new Map(env.storage)})];
  await Promise.all(devices.map(d=>d.page.onShow()));
  const winner=devices.find(d=>d.calls.some(c=>c.route==='table-start')), observer=devices.find(d=>d!==winner);
  assert.deepEqual(winner.calls.map(c=>c.route),['session','table-get','table-resume','table-start']);
  assert.deepEqual(observer.calls.map(c=>c.route),['session','table-get','table-resume','table-get']);
  assert.deepEqual(observer.calls.at(-1).input,{});assert.equal(winner.page.data.stats.hands,1);
  assert.notEqual(winner.page.hand.handId,old);assertPublic(winner.page.hand);
  const archived=await env.db.collection('poker_hands').where({owner:'A'}).limit(10).get();
  assert.deepEqual(archived.data.map(({handId,net})=>[handId,net]),[[old,winner.page.data.stats.net]]);
  for(const d of devices)d.page.onUnload();
});

test('account switch on a cold device cannot recover the prior account’s table or use a stale token',async () => {
  const env={db:database(),storage:new Map(),owner:'A'}, a=mount(env);
  await a.service.login();await a.page.onShow();await a.page.start();assertPublic(a.page.hand);
  a.page.onUnload();env.owner='B';
  const b=mount(env);await b.page.onShow();assert.deepEqual(b.calls.map(c=>c.route),['session']);
  assert.equal(b.page.hand,null);assert.equal(b.page.data.hasHand,false);assert.equal(b.service.currentTag(),'');
  await b.service.login();await b.page.onShow();assert.equal(b.page.data.mode,'online');assert.equal(b.page.hand,null);
  assert.deepEqual(b.calls.slice(-2).map(c=>c.route),['session','table-get']);b.page.onUnload();
});
