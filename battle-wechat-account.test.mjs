import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import account from './wechat/cloudfunctions/poker/account.js';
import arena from './wechat/miniprogram/lib/arena.js';

function setup() {
  const tables = new Map(); let tail = Promise.resolve();
  const db = {collection(name) {
    if (!tables.has(name)) tables.set(name,new Map()); const rows = tables.get(name);
    return {doc:id => ({get:async () => ({data:structuredClone(rows.get(id) || null)}),
      set:async ({data}) => rows.set(id,structuredClone({...data,_id:id})),remove:async () => rows.delete(id)}),
      where:q => ({limit:() => ({get:async () => ({data:[...rows.values()].filter(r=>Object.keys(q).every(k=>q[k]===r[k]))})})})};
  },runTransaction(fn) { const work=tail.then(()=>fn(db)); tail=work.catch(()=>{}); return work; }};
  const call = (openid,event) => dispatch({db,openid,ai(){assert.fail('unauthorized AI');},history(){assert.fail('unauthorized history');}},event);
  const login = async who => {const {token,account} = await call(who,{route:'login',input:{code:'wx-code'}}); return {token,account};};
  return {db,tables,call,login};
}
const makeHand = () => Object.assign(arena.createHand({heroPos:'utg'}),{turnSeq:1,deadline:Date.now()+30000,timeCardUsed:false,pendingRequestId:null});

test('every business route, including session and live drafts, requires a nonexpired token for the calling OPENID',async () => {
  const {tables,call,login}=setup(), a=await login('A'), b=await login('B');
  await assert.rejects(call('',{route:'login',input:{code:'wx-code',openid:'A'}}),{status:401});
  for (const route of ['session','account','checkin','profile-set','logout','prefs-get','prefs-set','ai-config','ai-settings','ai','save','list','get','stats','opportunities','notebook-add','notebook-remove','notebook-list','notebook-prompt','notebook-reveal','drill-list','drill-prompt','drill-reveal','live-get','live-put','future-route']) {
    for (const credentials of [{},{account:a.account},{...a,token:b.token},b]) {
      await assert.rejects(call('A',{route,...credentials,input:{openid:'B'}}),{status:401},route);
    }
  }
  await call('A',{route:'logout',...a}); await assert.rejects(call('A',{route:'session',...a}),{status:401});
  for (const row of tables.get('poker_sessions').values()) row.expiresAt = new Date(Date.now()-1);
  await assert.rejects(call('B',{route:'account',...b}),{status:401});
});
test('the user table records registration, nickname and every login per account',async () => {
  const {tables,call,login} = setup();
  const first = await call('A',{route:'login',input:{code:'wx-code',nickname:'  阿强  '}});
  const users = () => [...tables.get('poker_users').values()];
  assert.equal(users().length,1);
  const row = users()[0];
  assert.equal(row.owner,'A');
  assert.equal(row.account,first.account);
  assert.equal(row.nickname,'阿强');
  assert.match(row.registeredAt,/^\d{4}-\d{2}-\d{2}T/);
  assert.equal(row.loginCount,1);
  await login('A'); // A second login keeps the registration time and counts up.
  assert.equal(users().length,1);
  assert.equal(users()[0].registeredAt,row.registeredAt);
  assert.equal(users()[0].loginCount,2);
  assert.notEqual(users()[0].lastLoginAt,'');
  await login('B');
  assert.equal(users().length,2);
  assert.equal(users().find(u=>u.owner==='B').nickname,'');
  assert.notEqual(users().find(u=>u.owner==='B').account,first.account);
  await assert.rejects(call('A',{route:'login',input:{code:'wx-code',nickname:'x'.repeat(40)}}),{status:400});
  assert.equal(users().find(u=>u.owner==='A').nickname,'阿强');
});
test('concurrent daily claims grant once per owner; the next Shanghai date unlocks a new grant',async () => {
  const {db} = setup(), end = Date.parse('2026-12-13T15:59:59.900Z');
  const claims = await Promise.all(Array.from({length:6},()=>account.checkin(db,'A',end)));
  assert.equal(claims.reduce((sum,c)=>sum+c.granted,0),20);
  assert.ok(claims.every(c=>c.balance===20 && c.day==='2026-12-13'));
  assert.deepEqual(await account.checkin(db,'A',end+100),{balance:40,day:'2026-12-14',streak:2,already:false,granted:20});
  assert.equal((await account.checkin(db,'B',end+100)).balance,20);
});
function client(call,who,credentials) {
  const disk = new Map(); const url = new URL('./wechat/miniprogram/lib/live.js',import.meta.url), req=createRequire(url), mod={exports:{}};
  const state = {offline:false,loseAck:false,tag:credentials.account};
  const service = {currentTag:()=>state.tag,api:async (route,input,tag)=>{
    assert.equal(tag,credentials.account);
    if(state.offline) throw Error('offline');
    const res = await call(who,{...credentials,route,input});
    if(state.loseAck && route==='live-put') {state.loseAck=false; throw Error('lost ack');} return res;
  }};
  new Function('module','require','wx',readFileSync(url,'utf8'))(mod,k=>k==='./service'?service:req(k),{
    getStorageSync:k=>structuredClone(disk.get(k)),setStorageSync:(k,v)=>disk.set(k,structuredClone(v))});
  return {...mod.exports,state,disk};
}
test('checkpoints recover the exact hand, coalesce offline actions and survive a lost write acknowledgement',async () => {
  const {call,login}=setup(), a=await login('A'), first=client(call,'A',a), tag=a.account;
  assert.equal((await first.open(tag)).hand,null); const h=makeHand();
  first.state.loseAck=true; await assert.rejects(first.write(tag,h,h.handId),/lost ack/);
  first.state.offline=true; h.timeCardUsed=true; h.deadline+=60000;
  await assert.rejects(first.write(tag,h,h.handId),/offline/); assert.deepEqual(await first.open(tag),{hand:h,offline:true});
  first.state.offline=false; await first.flush(tag);
  const second=client(call,'A',await login('A')); assert.deepEqual((await second.open(tag)).hand,h);
  const b=await login('B'); assert.equal((await client(call,'B',b).open(b.account)).hand,null);
  await second.write(tag,null,h.handId);
  await assert.rejects(first.write(tag,h,h.handId),{status:409});
  assert.throws(()=>first.write(tag,h,h.handId),{status:409});
  assert.equal((await first.open(tag)).hand,null);
  first.state.tag=''; assert.throws(()=>first.write(tag,h,h.handId),{status:401});
});
test('invalid live hands and settling/clearing do not create duplicate history or resume archived hands',async()=>{
  const {call,login,db}=setup(), a=await login('A'), c=client(call,'A',a), tag=a.account;
  const h=makeHand(); await c.open(tag);
  await assert.rejects(c.write(tag,{...h,deck:['zz']},h.handId),{status:400});
  await c.write(tag,h,h.handId);
  await db.collection('poker_hands').doc('archived').set({data:{owner:'A',handKey:h.handId}});
  assert.equal((await c.open(tag)).hand,null);
});
