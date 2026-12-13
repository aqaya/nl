import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import {history} from './wechat/cloudfunctions/poker/history.js';
import arena from './wechat/miniprogram/lib/arena.js';

const root = new URL('./wechat/miniprogram/',import.meta.url);
const source = path => readFileSync(new URL(path,root),'utf8');
const liveUrl = new URL('./wechat/miniprogram/lib/live.js',import.meta.url), liveCode = readFileSync(liveUrl,'utf8');
const liveRequire = createRequire(liveUrl), arenaRequire = createRequire(new URL('./wechat/miniprogram/lib/arena.js',import.meta.url));
const pageUrl = new URL('./wechat/miniprogram/pages/arena/index.js',import.meta.url), pageCode = readFileSync(pageUrl,'utf8');
const pageRequire = createRequire(pageUrl);

// A database close enough to the wx SDK for the real router, history and checkpoint modules.
function database() {
  const rows = new Map(); let tail = Promise.resolve();
  const db = {runTransaction(fn) { const work = tail.then(() => fn(db)); tail = work.catch(() => {}); return work; },collection(name) {
    if (!rows.has(name)) rows.set(name,new Map());
    const t = rows.get(name);
    return {doc:_id => ({get:async () => ({data:structuredClone(t.get(_id) || null)}),
        set:async ({data}) => t.set(_id,structuredClone({...data,_id})),remove:async () => t.delete(_id)}),
      add:async ({data}) => t.set(data._id,structuredClone(data)),
      where:q => ({limit(n) { return {get:async () => ({data:[...t.values()].filter(r=>Object.entries(q).every(([k,v])=>r[k]===v)).slice(0,n)})}; }})};
  }};
  return {db,rows};
}
const tap = dataset => ({currentTarget:{dataset}});
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

// Mount the real page against the real client checkpoint store and the real cloud function.
function mount(env, shared) {
  let page, network; const calls = [], timers = new Map(), intervals = new Map();
  const timer = bucket => (fn,delay) => { const id = bucket.size + 1; bucket.set(id,{fn,delay}); return id; };
  const service = {
    ready:() => true, currentTag:() => env.tag,
    async session(){ if (!env.tag) throw Error('未登录'); return env.tag; },
    enqueueHand(tag,hand){ if (tag !== env.tag) throw Error('账号已变更'); env.queued.push(hand.handId); },
    api(route,input,tag){ if (tag !== env.tag) throw Error('账号已变更');
      calls.push({route,input});
      return dispatch({db:env.db,openid:env.owner,history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},
        {...env.credentials,route,input});
    }};
  const liveModule = {exports:{}};
  new Function('module','require','wx',liveCode)(liveModule,p => p === './service' ? service : p === './arena' ? arena : liveRequire(p), shared.wx);
  const wx = {...shared.wx,onNetworkStatusChange:fn=>{network=fn;},offNetworkStatusChange:()=>{network=null;}};
  vm.runInNewContext(pageCode,{Page:obj=>{page=obj;},wx,Date:{now:()=>env.now},
    require:p => p.endsWith('/service') ? service : p.endsWith('/live') ? liveModule.exports : p.endsWith('/arena') ? arena : pageRequire(p),
    setTimeout:timer(timers),clearTimeout:id=>timers.delete(id),setInterval:timer(intervals),clearInterval:id=>intervals.delete(id)});
  page.setData = function(data){ Object.assign(this.data,structuredClone(data)); };
  return {p:page,calls,timers,intervals,env,runAI(){ const entry = [...timers].find(([,v]) => v.delay === 300); if (!entry) return null;
    timers.delete(entry[0]); entry[1].fn(); return calls.at(-1); }};
}

test('a real page checkpoint survives a cold restart through the real cloud function',async() => {
  const {db,rows} = database();
  const storage = new Map();
  const shared = {wx:{getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),removeStorageSync:k=>storage.delete(k)}};
  const env = {db,rows,owner:'A',tag:'',now:1000,queued:[]};
  const login = await dispatch({db,openid:'A',history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},
    {route:'login',input:{code:'wx-code'}});
  env.credentials = {account:login.account,token:login.token}; env.tag = login.account;

  const first = mount(env,shared);
  first.p.onLoad(); await first.p.onShow();
  assert.equal(first.p.data.mode,'online');
  first.p.changeSeat({detail:{value:2}}); // UTG: the hero acts first.
  first.p.start();
  const handId = first.p.hand.handId;
  first.p.play(tap({turn:first.p.data.turn,action:'call'}));
  assert.equal(first.p.hand.actions.length,1);
  const actor = first.p.hand.actor;
  await flush(20);
  // The cloud function accepted the page's own hand shape.
  const live = rows.get('poker_live').get([...rows.get('poker_live').keys()][0]);
  assert.equal(live.handId,handId);
  assert.equal(rows.get('poker_users').get(live.userId).owner,env.owner);
  assert.equal(live.json ? JSON.parse(live.json).actions.length : 0,1);

  // A cold restart: new page, same storage and same cloud account.
  const second = mount(env,shared);
  second.p.onLoad(); await second.p.onShow();
  assert.equal(second.p.data.mode,'online');
  assert.equal(second.p.hand.handId,handId);
  assert.equal(second.p.hand.actions.length,1);
  assert.deepEqual(second.p.hand.seats.map(s=>s.stack),first.p.hand.seats.map(s=>s.stack));
  assert.equal(second.p.hand.actor,actor);
  assert.equal(second.p.data.stats.hands,0);
  // The restored hand is playable and keeps writing to the same cloud record.
  const ai = second.runAI();
  assert.ok(ai && ai.route === 'ai');
  ai.input && assert.equal(ai.input.handId,handId);
  second.p.onUnload(); first.p.onUnload();
});

test('the server rejects a forged hand and keeps another account out of the checkpoint',async() => {
  const {db,rows} = database();
  const a = await dispatch({db,openid:'A',history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},{route:'login',input:{code:'wx'}});
  const b = await dispatch({db,openid:'B',history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},{route:'login',input:{code:'wx'}});
  const hand = arena.createHand({heroPos:'utg'});
  Object.assign(hand,{turnSeq:1,deadline:Date.now()+30000,timeCardUsed:false,pendingRequestId:null});
  const put = (who,credentials,body) => dispatch({db,openid:who,history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},
    {...credentials,route:'live-put',input:body});
  await assert.rejects(put('A',{account:a.account,token:a.token},{base:'',writer:arena.uuid(),seq:1,hand:{...hand,seats:'nope'}}),{status:400});
  await assert.rejects(put('B',{account:a.account,token:a.token},{base:'',writer:arena.uuid(),seq:1,hand}),{status:401});
  await assert.rejects(put('A',{account:a.account,token:a.token},{base:'',writer:arena.uuid(),seq:1,
    hand:{...hand,deck:[...hand.deck.slice(0,-1),hand.deck[0]]}}),{status:400});
  assert.equal((rows.get('poker_live') || new Map()).size,0);
  await put('A',{account:a.account,token:a.token},{base:'',writer:arena.uuid(),seq:1,hand});
  assert.equal(rows.get('poker_live').size,1);
  const bView = await dispatch({db,openid:'B',history,ai:()=>{throw Error('offline');},modelOptions:()=>({options:[],default:null})},
    {route:'live-get',account:b.account,token:b.token});
  assert.equal(bView.hand,null);
});
