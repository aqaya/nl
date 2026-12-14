import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';

const UNIT = 'adunit-0123456789abcdef', ENV = 'POKER_REWARDED_AD_UNIT_ID';
const START = Date.parse('2026-12-14T04:00:00Z'), DAY = 86_400_000, TTL = 600_000;
const attempt = i => i.toString(16).padStart(32,'0');
const status = remaining => ({enabled:true,remaining,reward:10,limit:3});
const success = already => ({granted:10,already});

// Snapshot transactions: failed attempts discard all staged writes. Conflicting
// commits rerun the whole callback against fresh data (including a fresh clock).
function database() {
  let rows = new Map(), revision = 0;
  const controls = {access:[],retries:0};
  function view(store,onWrite) {
    return {collection(table) {
      controls.access.push(table);
      if (table === controls.unavailable) throw Error('collection unavailable');
      return {doc(id) {
        const key = `${table}/${id}`;
        return {get:async () => ({data:structuredClone(store.get(key) ?? null)}),
          set:async ({data}) => {store.set(key,structuredClone({...data,_id:id})); onWrite();},
          update:async ({data}) => {assert.ok(store.has(key)); store.set(key,{...store.get(key),...structuredClone(data)}); onWrite();}};
      }};
    }};
  }
  const db = {collection:table => view(rows,()=>revision++).collection(table),async runTransaction(fn) {
    for (let n=0;n<20;n++) {
      const start = revision, draft = structuredClone(rows); let dirty = false;
      const result = await fn(view(draft,()=>{dirty=true;}));
      if (controls.beforeCommit) {
        const hook = controls.beforeCommit; delete controls.beforeCommit;
        if (hook() === 'retry') {controls.retries++; continue;}
      }
      if (revision !== start) {controls.retries++; continue;}
      if (dirty) {rows=draft; revision++;}
      return result;
    }
    throw Error('retry limit');
  }};
  return {db,controls,records:table => [...rows].filter(([k])=>k.startsWith(`${table}/`)).map(([,r])=>structuredClone(r))};
}
function setup(t) {
  const previous = process.env[ENV]; process.env[ENV] = UNIT;
  t.after(()=>{if (previous === undefined) delete process.env[ENV]; else process.env[ENV]=previous;});
  const clock = {now:START}; t.mock.method(Date,'now',()=>clock.now);
  const store = database();
  const call = (openid,event) => dispatch({db:store.db,openid},event);
  async function login(owner) {
    const {account,token} = await call(owner,{route:'login',input:{code:'wx-code'}});
    return (route,input={}) => call(owner,{route,input,account,token});
  }
  return {...store,clock,login,call};
}
const begin = (api,i) => api('ad-begin',{attemptId:attempt(i)});
const claim = (api,intentId) => api('ad-claim',{intentId});
const cancel = (api,intentId) => api('ad-cancel',{intentId});

test('ad routes are login-gated; missing or malformed configuration needs no rewarded collection',async t=>{
  const {login,call,controls} = setup(t);
  controls.unavailable = 'poker_rewarded';
  const api = await login('A'); await api('account'); // independent even with a valid unit
  for (const route of ['ad-status','ad-begin','ad-claim','ad-cancel'])
    await assert.rejects(call('A',{route}),{status:401});
  for (const value of [undefined,'','wx1234567890123456','adunit-','adunit-0123456789abcde!']) {
    if (value === undefined) delete process.env[ENV]; else process.env[ENV]=value;
    assert.deepEqual(await api('ad-status'),{...status(0),enabled:false});
    await assert.rejects(begin(api,1),{status:503});
  }
  assert.ok(!controls.access.includes('poker_rewarded'));
  process.env[ENV]=UNIT; await assert.rejects(api('ad-status'),/collection unavailable/);
  assert.equal((await api('account')).wallet.balance,0);
});

test('strict payloads, owner isolation, one pending intent and matching cancellation',async t=>{
  const {login,records} = setup(t), a = await login('A'), b = await login('B');
  for (const input of [{},{attemptId:'F'.repeat(32)},{attemptId:attempt(1)+'0'},{attemptId:attempt(1),account:'B'}])
    await assert.rejects(a('ad-begin',input),{status:400});
  const [x,y] = await Promise.all([begin(a,1),begin(a,1)]);
  assert.deepEqual(x,y); assert.deepEqual(Object.keys(x).sort(),['adUnitId','intentId']);
  assert.match(x.intentId,/^[a-f0-9]{48}$/); assert.equal(x.adUnitId,UNIT);
  await assert.rejects(begin(a,2),{status:409});
  const z = await begin(b,1); assert.notEqual(z.intentId,x.intentId);
  await assert.rejects(claim(b,x.intentId),{status:409});
  assert.deepEqual(await cancel(b,x.intentId),{ok:true});
  await assert.rejects(a('ad-claim',{intentId:x.intentId,granted:100}),{status:400});
  await assert.rejects(cancel(a,attempt(1)),{status:400});
  assert.deepEqual(await cancel(a,x.intentId),{ok:true});
  const next = await begin(a,2);
  assert.deepEqual(await cancel(a,x.intentId),{ok:true});
  await assert.rejects(claim(a,x.intentId),{status:409});
  assert.deepEqual(await claim(a,next.intentId),success(false));
  await assert.rejects(claim(b,next.intentId),{status:409});
  assert.equal((await b('account')).wallet.balance,0);
  assert.deepEqual(await claim(b,z.intentId),success(false));
  assert.equal(records('poker_rewarded').length,2);
});

test('a begin replay never extends the deadline; retries reevaluate the clock at Shanghai midnight',async t=>{
  const {login,clock,controls} = setup(t), a = await login('A');
  const first = await begin(a,1); clock.now+=TTL-1;
  assert.deepEqual(await begin(a,1),first); clock.now++;
  await assert.rejects(claim(a,first.intentId),{status:409});
  await assert.rejects(begin(a,1),{status:409});
  clock.now=Date.parse('2026-12-14T15:59:59.999Z');
  const late = await begin(a,2);
  controls.beforeCommit=()=>{clock.now++; return 'retry';};
  await assert.rejects(claim(a,late.intentId),{status:409});
  assert.equal((await a('account')).wallet.balance,0);
  assert.deepEqual(await a('ad-status'),status(3));
  const fresh = await begin(a,3); await cancel(a,late.intentId);
  assert.deepEqual(await claim(a,fresh.intentId),success(false));
});

test('claim rechecks server configuration; old intents cannot cancel or collect replacements',async t=>{
  const {login} = setup(t), a = await login('A'), old = await begin(a,1);
  delete process.env[ENV]; await assert.rejects(claim(a,old.intentId),{status:410});
  process.env[ENV]='adunit-fedcba9876543210';
  await assert.rejects(claim(a,old.intentId),{status:409});
  const fresh = await begin(a,2); await cancel(a,old.intentId);
  assert.equal(fresh.adUnitId,process.env[ENV]);
  assert.deepEqual(await claim(a,fresh.intentId),success(false));
  assert.deepEqual(await a('ad-status'),status(2));
});

test('three grants per Beijing day; only today and yesterday confirm even at quota or after shutdown',async t=>{
  const {login,clock,records} = setup(t), a = await login('A'), ids=[];
  for (let day=0;day<3;day++) {
    clock.now=START+day*DAY; assert.deepEqual(await a('ad-status'),status(3));
    for (let i=0;i<3;i++) {
      const {intentId}=await begin(a,day*3+i); ids.push(intentId);
      assert.deepEqual(await claim(a,intentId),success(false));
      assert.deepEqual(await a('ad-status'),status(2-i));
    }
    await assert.rejects(begin(a,100),{status:429});
    assert.deepEqual(await claim(a,ids.at(-1)),success(true));
    assert.equal(records('poker_rewarded')[0].receipts.length,Math.min(6,ids.length));
  }
  delete process.env[ENV];
  for (const id of ids.slice(3)) assert.deepEqual(await claim(a,id),success(true));
  await assert.rejects(claim(a,ids[0]),{status:410});
  assert.equal((await a('account')).wallet.balance,90);
});

test('failed commit rolls back wallet and receipt; racing claims and check-in retry without lost updates',async t=>{
  const {login,controls,clock} = setup(t), a = await login('A');
  await a('checkin'); clock.now+=DAY;
  const {intentId} = await begin(a,1);
  controls.beforeCommit=()=>{throw Error('abort commit');};
  await assert.rejects(claim(a,intentId),/abort commit/);
  assert.deepEqual(await a('ad-status'),status(3));
  assert.equal((await a('account')).wallet.balance,20);
  const [x,y,c] = await Promise.all([claim(a,intentId),claim(a,intentId),a('checkin')]);
  assert.deepEqual([x,y].sort((a,b)=>Number(a.already)-Number(b.already)),[success(false),success(true)]);
  assert.equal(c.granted,20); assert.ok(controls.retries>0);
  assert.deepEqual(await a('ad-status'),status(2));
  assert.deepEqual((await a('account')).wallet,{day:'2026-12-15',lastDay:'2026-12-15',checkedIn:true,streak:2,balance:50,grantedToday:20});
});
