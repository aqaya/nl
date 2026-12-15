import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import account from './wechat/cloudfunctions/poker/account.js';
import {putPreference} from './wechat/cloudfunctions/poker/prefs.js';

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

test('every business route, including retired and authoritative tables, requires a nonexpired token for the calling OPENID',async () => {
  const {tables,call,login}=setup(), a=await login('A'), b=await login('B');
  await assert.rejects(call('',{route:'login',input:{code:'wx-code',openid:'A'}}),{status:401});
  for (const route of ['session','account','checkin','profile-set','logout','prefs-get','prefs-set','ai-config','ai-settings','ai','save','list','get','stats','opportunities','notebook-add','notebook-remove','notebook-list','notebook-prompt','notebook-reveal','drill-list','drill-prompt','drill-reveal','live-get','live-put','table-get','table-start','table-act','table-next','table-end','exercise-start','exercise-get','exercise-act','exercise-next','future-route']) {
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
test('retired clients cannot read either live slot, forge settlement or drive a table through ai',async () => {
  const {call,login,tables}=setup(), a=await login('A');
  const invoke = (route,input={}) => call('A',{...a,route,input});
  const active = await invoke('table-start',{version:'',requestId:randomUUID(),stack:100,seatMode:'utg'});
  const handId = active.hand.handId;
  for (const route of ['live-get','live-put','save']) {
    await assert.rejects(invoke(route,{hand:{handId}}),{status:410,message:/升级/});
  }
  for (const kind of ['decision','coach','unknown',undefined]) {
    await assert.rejects(invoke('ai',{kind,handId,seq:1,requestId:randomUUID(),prompt:'fake'}),{status:410});
  }
  assert.deepEqual(await invoke('table-get'),active);
  assert.equal(tables.has('poker_hands'),false);
  assert.equal(tables.has('poker_feedback'),false);
  for (const route of ['ai-config','ai-settings']) {
    await assert.rejects(invoke(route,route==='ai-settings'?{enabled:false}:{}),{status:400,message:/不支持/});
  }
});

test('range and recommend dispatch for both new users and legacy opt-outs',async () => {
  const {db,login}=setup();
  await putPreference(db,'legacy','ai',{enabled:false});
  for (const who of ['new','legacy']) {
    const credentials=await login(who);
    for (const kind of ['range','recommend']) {
      const input={kind,prompt:'BTN range?'}, expected={text:'AA,AKs'};
      const ai=(database,owner,args)=>{assert.equal(database,db);assert.equal(owner,who);assert.deepEqual(args,input);return expected;};
      assert.deepEqual(await dispatch({db,openid:who,ai},{...credentials,route:'ai',input}),expected);
    }
  }
});
