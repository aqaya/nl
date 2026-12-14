import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dispatch} from './wechat/cloudfunctions/poker/router.js';
import {history} from './wechat/cloudfunctions/poker/history.js';
import arena from './wechat/miniprogram/lib/arena.js';

const root = new URL('./wechat/miniprogram/',import.meta.url);
const source = path => readFileSync(new URL(path,root),'utf8');
function setup() {
  const rows = new Map(), storage = new Map(), options = [{provider:'minimax',model:'MiniMax-M3'}];
  const env = {owner:'A',online:true,relaunches:0,wxLogins:0,calls:[]};
  const db = {runTransaction:fn => fn(db),collection(name) {
    if (env.dbDown) throw Error('private-diagnostics');
    if (!rows.has(name)) rows.set(name,new Map());
    const t = rows.get(name);
    return {doc:_id => ({get:async () => ({data:t.get(_id) || null}),set:async ({data}) => t.set(_id,{...data,_id}),remove:async () => t.delete(_id)}),
      add:async ({data}) => t.set(data._id,data),where:q => ({limit(n) { return {get:async () => ({data:[...t.values()].filter(r => Object.entries(q).every(([k,v]) => r[k]===v)).slice(0,n)})}; }})};
  }};
  const call = event => dispatch({db,openid:env.owner,history,ai:()=>{throw Error('No network in integration tests');},modelOptions:()=>({options,default:options[0]})},event);
  const wx = {login:({success})=>{env.wxLogins++;success({code:'test-login-code'});},cloud:{init(){},callFunction:async ({data}) => {
    env.calls.push(data); if (!env.online) throw Error('Offline');
    try { const reply = await call(data); if (env.intercept) return await env.intercept(data,reply); return {result:{ok:true,data:reply}}; }
    catch (err) { return {result:{ok:false,status:err.status,error:err.message}}; }
  }},onNetworkStatusChange:fn=>{env.reconnect=fn;},reLaunch:()=>env.relaunches++,getStorageInfoSync:()=>({keys:[...storage.keys()]}),
    getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),removeStorageSync:k=>storage.delete(k)};
  const restart = () => {const m={exports:{}};new Function('module','require','wx',source('lib/service.js'))(m,()=>({cloudEnv:'test'}),wx);return m.exports;};
  const service = restart();
  const page = (path,getApp=()=>({retryPending(){}})) => {let p;
    new Function('Page','require','getApp',source(path+'.js'))(o=>{p={...o,data:{...o.data},setData(data){Object.assign(this.data,data);}};},p=>p.endsWith('/service') ? service : createRequire(new URL(path+'.js',root))(p),getApp);return p;};
  const pending = () => [...storage.keys()].filter(k=>k.startsWith('poker:pending:'));
  return {env,service,page,call,storage,rows,options,wx,db,restart,pending};
}
const unauthorized = e => e?.status === 401;
function settlement() {const h=arena.createHand({heroPos:'bb'});arena.resign(h);return h.result;}

test('explicit wx.login, account page, nickname, check-in and revoked logout; no anonymous session or business requests',async () => {
  const {env,service,page,call,restart}=setup(), ui=page('pages/data/account');
  ui.onLoad(); await ui.onShow();
  await assert.rejects(service.session(true),unauthorized); await assert.rejects(service.api('account'),unauthorized);
  assert.deepEqual(env.calls,[]); assert.equal(env.wxLogins,0); assert.equal(ui.data.hasSession,false);
  await ui.login(); assert.equal(env.wxLogins,1); assert.deepEqual(env.calls[0],{route:'login',input:{code:'test-login-code'}});
  assert.equal(ui.data.wallet.balance,0); assert.equal(ui.data.account,service.currentTag()); assert.equal(ui.data.hasSession,true);
  const cold=restart(); assert.equal(cold.currentTag(),''); assert.equal(await cold.session(),ui.data.account);
  const credential=env.calls.at(-1); assert.equal(credential.route,'session'); assert.ok(credential.token);
  await ui.checkin(); assert.equal(ui.data.wallet.balance,20); assert.match(ui.data.message,/20/);
  await ui.checkin(); assert.equal(ui.data.wallet.balance,20); assert.match(ui.data.message,/已签到/);
  ui.editName({detail:{value:'  新昵称  '}}); await ui.saveName(); await ui.refresh(); assert.equal(ui.data.nickname,'新昵称');
  assert.equal(ui.data.wallet.checkedIn,true); assert.equal(env.wxLogins,1);
  assert.ok(env.calls.slice(1).every(c=>c.account === credential.account && c.token === credential.token));
  await ui.logout(); assert.equal(ui.data.hasSession,false); assert.equal(ui.data.account,''); assert.equal(ui.data.wallet,null);
  await assert.rejects(call(credential),unauthorized); await assert.rejects(restart().session(),unauthorized);
});
test('guest local training works offline without cloud calls or a settlement queue',async () => {
  const {env,service,storage}=setup(), hand=settlement(), tag='a'.repeat(32);
  env.online=false;
  await assert.rejects(service.api('save',{hand},tag),unauthorized);
  assert.throws(()=>service.enqueueHand(tag,hand),unauthorized);
  const path='tools/pages/index/index.js', req=createRequire(new URL(path,root));let tools;
  new Function('Page','require',source(path))(p=>{tools={...p,setData(v){Object.assign(this.data,v);}};},req);
  tools.onLoad({tool:'rankings'});assert.equal(tools.data.error,'');assert.ok(tools.data.result.table.rows.length>0);
  assert.deepEqual(env.calls,[]);assert.equal(env.wxLogins,0);assert.equal(storage.size,0);
});
test('settings and credentials cannot silently follow a platform account switch',async () => {
  const {env,service,page,options,call} = setup(), settings=page('pages/settings/index');
  const a=await service.login(); await settings.onShow();
  assert.deepEqual(settings.data.choices,[null,...options]); assert.equal(settings.data.index,0);
  settings.select({detail:{value:'1'}}); await settings.save(); await settings.onShow(); assert.equal(settings.data.index,1);
  await assert.rejects(service.api('ai-settings',{enabled:true,model:'not-offered',provider:'minimax'}),/尚未配置/);
  env.owner='B'; await assert.rejects(service.session(true),unauthorized); assert.equal(env.relaunches,1); assert.equal(service.currentTag(),'');
  const count=env.calls.length; await assert.rejects(service.api('ai-config'),unauthorized);assert.equal(env.calls.length,count);
  const b=await service.login(); await settings.onShow(); assert.equal(settings.data.index,0); assert.notEqual(b.account,a.account);
  await assert.rejects(call({route:'session',account:b.account,token:a.token}),unauthorized);
  await service.logout(); env.owner='A'; await service.login(); await settings.onShow(); assert.equal(settings.data.index,1);
});
test('settlement is queued synchronously before network; only its explicitly authenticated owner can replay it',async () => {
  const {env,service,rows,storage,pending} = setup(), hand=settlement();
  const {account:a}=await service.login(); env.online=false;
  const save=service.api('save',{hand},a);const [key]=pending();assert.deepEqual(storage.get(key),hand);
  await assert.rejects(save,/本机重试队列/);
  env.online=true; env.owner='B'; await assert.rejects(service.retrySaves(),unauthorized); assert.deepEqual(pending(),[key]);
  await service.login(); await service.retrySaves(); assert.deepEqual(pending(),[key]); assert.ok(!rows.has('poker_hands'));
  const callCount=env.calls.length;
  assert.throws(()=>service.enqueueHand(a,hand),unauthorized); await assert.rejects(service.api('save',{hand},a),unauthorized);assert.equal(env.calls.length,callCount);
  await service.logout();env.owner='A';await service.login();await service.retrySaves(a);
  assert.equal(pending().length,0);const [row]=rows.get('poker_hands').values();
  assert.equal(row.owner,'A'); assert.equal(row.handId,hand.handId); assert.equal(row.net,-1);
  assert.equal(rows.get('poker_users').get(row.userId).owner,'A');
  assert.deepEqual(await service.api('save',{hand},a),{saved:true}); assert.equal(rows.get('poker_hands').size,1);
  await assert.rejects(service.api('save',{hand:{handId:hand.handId}},a),/格式无效/); assert.equal(pending().length,0);
});
test('ambiguous archive acknowledgements and offline logout retain pending work across explicit login',async () => {
  const {env,service,pending,restart}=setup(), {account}=await service.login(), hand=settlement();
  env.intercept=(req,data)=>({result:{ok:true,data:req.route==='save' ? {} : data}});
  await assert.rejects(service.api('save',{hand},account),/本机重试队列/);await assert.rejects(service.retrySaves(),/尚未确认/);assert.equal(pending().length,1);
  env.online=false;await assert.rejects(service.logout(),/本机退出/);assert.equal(service.currentTag(),'');await assert.rejects(restart().session(),unauthorized);assert.equal(pending().length,1);
  env.online=true;env.intercept=null;await service.login();await service.retrySaves();assert.equal(pending().length,0);
});
test('failed identity refresh cannot queue unpinned work; a mismatching 200 response cannot adopt another account',async () => {
  const {env,service,storage,pending,restart}=setup(), {account:a}=await service.login(), hand=settlement();
  env.owner='B';env.online=false;await assert.rejects(service.session(true));
  await assert.rejects(service.api('save',{hand}));assert.deepEqual(pending(),[]);
  const cold=restart();await assert.rejects(cold.session(true));assert.equal(cold.currentTag(),'');assert.throws(()=>cold.enqueueHand(a,hand),unauthorized);
  env.online=true;env.owner='A';env.intercept=()=>({result:{ok:true,data:{account:'b'.repeat(32)}}});
  await assert.rejects(service.session(true),unauthorized);assert.equal(storage.size,0);assert.equal(env.wxLogins,1);
});
test('expired cached credentials and late successful responses after logout are rejected',async () => {
  const {env,service,storage,restart}=setup(), a=await service.login();
  const [key]=storage.keys();storage.set(key,{...storage.get(key),expiresAt:Date.now()-1});
  await assert.rejects(restart().session(),unauthorized);assert.equal(storage.has(key),false);
  let release,started;const wait=new Promise(r=>{started=r;});
  env.intercept=async (req,reply)=>{if(req.route==='account'){started();await new Promise(r=>{release=r;});}return {result:{ok:true,data:reply}};};
  const reading=service.api('account');await wait;await service.logout();env.owner='B';const b=await service.login();release();
  await assert.rejects(reading,unauthorized);assert.notEqual(a.account,b.account);assert.equal(service.currentTag(),b.account);
});
test('app foreground and network reconnect verify cached identity, finish settlements, then flush live work',async () => {
  const {env,service,wx,pending}=setup();let app;const order=[];
  const svc={...service,retrySaves:async tag=>{order.push(['save',tag]);await service.retrySaves(tag);}};
  new Function('App','wx','require',source('app.js'))(o=>{app=o;},wx,path=>path.endsWith('service')?svc:path.endsWith('live')?{flush:async tag=>order.push(['live',tag])}:{cloudEnv:'test'});
  const tick=()=>new Promise(r=>setImmediate(r));
  app.onLaunch();app.onShow();await tick();assert.deepEqual(env.calls,[]);assert.deepEqual(order,[]);assert.equal(env.wxLogins,0);
  const {account}=await service.login();const hand=settlement();service.enqueueHand(account,hand);env.reconnect({isConnected:false});await tick();assert.deepEqual(order,[]);
  env.reconnect({isConnected:true});await tick();assert.deepEqual(order,[['save',account],['live',account]]);assert.equal(pending().length,0);
  app.onShow();await tick();assert.deepEqual(order.slice(2),order.slice(0,2));
  env.owner='B';app.onShow();await tick();assert.equal(order.length,4);assert.equal(service.currentTag(),'');assert.equal(env.wxLogins,1);
});
test('entry point requires login and returns the catalog without disclosing SDK diagnostics',async () => {
  const {db,env}=setup(),entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url),req=createRequire(entry),exp={};
  const cloud={init(){},getWXContext:()=>({OPENID:'A'}),database:()=>db};
  new Function('exports','require',readFileSync(entry,'utf8'))(exp,p=>p==='wx-server-sdk'?cloud:req(p));
  assert.equal((await exp.main({route:'session'})).status,401);
  const {data:{account,token}}=await exp.main({route:'login',input:{code:'wx-test'}});
  const config=await exp.main({route:'ai-config',account,token}); assert.ok(Array.isArray(config.data.options));
  const wrong=await exp.main({route:'stats',account:'someone-else',token}); assert.equal(wrong.status,401);
  env.dbDown=true; const error=await exp.main({route:'ai-config',account,token});assert.equal(error.status,503);assert.doesNotMatch(error.error,/private-diagnostics/);
});
test('all registered native pages load and expose their WXML event handlers',() => {
  const app=JSON.parse(source('app.json'));
  const paths=[...app.pages,...app.subpackages.flatMap(({root,pages})=>pages.map(p=>`${root}/${p}`))];
  for (const {pagePath} of app.tabBar.list) assert.ok(app.pages.includes(pagePath));
  for (const path of paths) {
    let page; const req=createRequire(new URL(path+'.js',root));
    new Function('Page','require',source(path+'.js'))(p=>{page=p;},req);
    JSON.parse(source(path+'.json')); statSync(new URL(path+'.wxss',root));
    for (const match of source(path+'.wxml').matchAll(/\s(?:bind|catch):?[\w-]+="([\w$]+)"/g)) assert.equal(typeof page[match[1]],'function',`${path} ${match[1]}`);
  }
});
