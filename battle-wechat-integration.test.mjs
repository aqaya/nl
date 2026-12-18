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
  const rows = new Map(), storage = new Map();
  const env = {owner:'A',online:true,relaunches:0,wxLogins:0,calls:[]};
  const db = {command:{in:ids=>({ids})},runTransaction:fn => fn(db),collection(name) {
    if (env.dbDown) throw Error('private-diagnostics');
    if (!rows.has(name)) rows.set(name,new Map());
    const t = rows.get(name);
    return {doc:_id => ({get:async () => ({data:t.get(_id) || null}),set:async ({data}) => t.set(_id,{...data,_id}),
        update:async ({data}) => Object.assign(t.get(_id),data), remove:async () => t.delete(_id)}),
      add:async ({data}) => { if (env.archiveDown && name==='poker_hands') throw Error('archive unavailable'); t.set(data._id,data); },
      where:q => ({orderBy(){return this;},limit(n) { return {get:async () => ({data:[...t.values()].filter(r => Object.entries(q).every(([k,v]) => v?.ids ? v.ids.includes(r[k]) : r[k]===v)).slice(0,n)})}; }})};
  }};
  const call = event => dispatch({db,openid:env.owner,history,ai:()=>{throw Error('No network in integration tests');}},event);
  const wx = {login:({success})=>{env.wxLogins++;success({code:'test-login-code'});},cloud:{init(){},callFunction:async ({data}) => {
    env.calls.push(data); if (!env.online) throw Error('Offline');
    try { const reply = await call(data); if (env.intercept) return await env.intercept(data,reply); return {result:{ok:true,data:reply}}; }
    catch (err) { return {result:{ok:false,status:err.status,error:err.message}}; }
  }},onNetworkStatusChange:fn=>{env.reconnect=fn;},reLaunch:()=>env.relaunches++,getStorageInfoSync:()=>({keys:[...storage.keys()]}),
    getStorageSync:k=>structuredClone(storage.get(k)),setStorageSync:(k,v)=>storage.set(k,structuredClone(v)),removeStorageSync:k=>storage.delete(k)};
  const restart = () => {const m={exports:{}};new Function('module','require','wx',source('lib/service.js'))(m,()=>({cloudEnv:'test'}),wx);return m.exports;};
  const service = restart(), liveModule={exports:{}};
  new Function('module','require','wx',source('lib/live.js'))(liveModule,()=>service,wx);
  const live=liveModule.exports;
  const page = (path,getApp=()=>({retryPending(){}})) => {let p;
    new Function('Page','require','getApp',source(path+'.js'))(o=>{p={...o,data:{...o.data},setData(data){Object.assign(this.data,data);}};},p=>p.endsWith('/service') ? service : p.endsWith('/live') ? live : createRequire(new URL(path+'.js',root))(p),getApp);return p;};
  const pending = () => [...storage.keys()].filter(k=>k.startsWith('poker:pending:'));
  return {env,service,live,page,call,storage,rows,wx,db,restart,pending};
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
  const path='tools/pages/index/index.js', req=createRequire(new URL(path,root));let tools;
  new Function('Page','require',source(path))(p=>{tools={...p,setData(v){Object.assign(this.data,v);}};},req);
  tools.onLoad({tool:'rankings'});assert.equal(tools.data.error,'');assert.ok(tools.data.result.table.rows.length>0);
  assert.deepEqual(env.calls,[]);assert.equal(env.wxLogins,0);assert.equal(storage.size,0);
});
test('rankings imports the last committed matrix across tabs without a page stack or storage', async () => {
  const {page,env,storage} = setup();
  const ranking = () => { const p=page('tools/pages/index/index'); p.onLoad({tool:'rankings'}); return p; };
  const first=ranking(); first.update('rankRange','KK'); first.importRange();
  assert.match(first.data.error,/范围分析/); assert.equal(first.forms.rankings.rankRange,'KK');
  const analysis=page('pages/analysis/index'); analysis.onLoad();
  const tap = data => ({currentTarget:{dataset:data}});
  function imported() { analysis.onHide(); const p=ranking(); p.importRange(); assert.equal(p.data.error,''); return p; }
  assert.equal(imported().forms.rankings.rankRange,Object.keys(analysis.w.grid).join(', '));
  await analysis.onShow(); analysis.w.table={AA:'raise:50',KK:'fold',QQ:'call:0',AKs:'allin'};
  analysis.tableOp(tap({op:'push'}));
  const p=imported(); assert.equal(p.forms.rankings.rankRange,'AA, AKs'); assert.equal(p.data.result.table.rows.length,2);
  await analysis.onShow(); analysis.clearGrid();
  assert.equal(imported().data.result.table.rows.length,0);
  assert.equal(storage.size,0); assert.deepEqual(env.calls,[]);
});

test('account changes discard the matrix, including writes by an obsolete analysis page', async () => {
  const {env,service,page,restart}=setup();
  const rankings=()=>{const p=page('tools/pages/index/index');p.onLoad({tool:'rankings'});p.importRange();return p;};
  await service.login();
  const analysis=page('pages/analysis/index'); analysis.onLoad(); await analysis.onShow();
  analysis.w.table={T2o:'call'}; analysis.tableOp({currentTarget:{dataset:{op:'push'}}}); analysis.onHide();
  assert.equal(rankings().forms.rankings.rankRange,'T2o');
  assert.equal(restart().localSessionState().analysisGrid,undefined,'cold launch must not restore the matrix');
  await service.logout(); assert.match(rankings().data.error,/范围分析/);
  env.owner='B'; await service.login(); analysis.applyChart();
  assert.match(rankings().data.error,/范围分析/);
  await analysis.onShow(); assert.notDeepEqual(analysis.w.table,{T2o:'call'});
  assert.equal(rankings().forms.rankings.rankRange,Object.keys(analysis.w.grid).join(', '));
  env.owner='A'; await assert.rejects(service.session(true),unauthorized); assert.match(rankings().data.error,/范围分析/);
});

test('cloud archive entry offers no model settings and never requests preferences across account switches',async () => {
  const {env,service,page,call,rows}=setup(), settings=page('pages/settings/index');
  assert.match(source('pages/data/index.wxml'),/<navigator\b[^>]*url="\/pages\/settings\/index"[^>]*>\s*云端归档/);
  assert.doesNotMatch(source('pages/settings/index.wxml'),/<picker\b|模型设置/);
  const a=await service.login(); await settings.onShow(); await settings.retry();
  env.owner='B'; await assert.rejects(service.session(true),unauthorized); assert.equal(env.relaunches,1); assert.equal(service.currentTag(),'');
  const count=env.calls.length; await assert.rejects(service.api('table-get'),unauthorized); assert.equal(env.calls.length,count);
  const b=await service.login(); await settings.onShow(); await settings.retry(); assert.notEqual(b.account,a.account);
  await assert.rejects(call({route:'session',account:b.account,token:a.token}),unauthorized);
  assert.deepEqual(env.calls.filter(c=>c.route==='table-get').map(c=>c.account),[a.account,b.account]);
  assert.deepEqual(env.calls.filter(c=>['ai-config','ai-settings','prefs-get','prefs-set'].includes(c.route)),[]);
  assert.equal(rows.has('poker_prefs'),false);
});
test('settings reports legacy data only to its owner; retries cannot send, clear or restore it',async () => {
  const {env,service,live,page,storage,rows} = setup(), settings=page('pages/settings/index');
  const {account:a}=await service.login(), hand=settlement();
  const slot=`poker:live:v1:${a}`, queue=`poker:pending:${a}:${hand.handId}`;
  storage.set(slot,{hand,dirty:true}); storage.set(queue,hand);
  for (const route of ['live-get','live-put','save']) await assert.rejects(service.api(route,{hand},a),{status:410});
  await settings.onShow(); assert.match(settings.data.legacyNotice,/保留.*不会上传/);
  await settings.retry(); assert.equal(env.calls.at(-1).route,'table-get');assert.deepEqual(env.calls.at(-1).input,{activeOnly:true});
  assert.match(settings.data.message,/云端.*归档/); assert.equal(rows.has('poker_hands'),false);
  env.online=false; await assert.rejects(live.open(a),/连接云服务/);
  env.online=true; await service.logout();env.owner='B';await service.login();await settings.onShow();
  assert.equal(settings.data.legacyNotice,''); assert.equal(live.legacyNotice(a),'');
  await settings.retry(); assert.deepEqual(env.calls.at(-1).input,{activeOnly:true});
  assert.deepEqual(storage.get(slot),{hand,dirty:true}); assert.deepEqual(storage.get(queue),hand);
  assert.ok(env.calls.every(c=>!['live-get','live-put','save'].includes(c.route)));
});
test('pre-upgrade archives remain readable by their owner, not by another account',async () => {
  const {db,env,service}=setup(), hand=settlement();
  await history(db,'A','save',hand); // Seed an already published history; no client write route.
  await service.login(); const result=await service.api('get',{handId:hand.handId});
  assert.deepEqual(result.hand,hand); await service.logout();env.owner='B';await service.login();
  await assert.rejects(service.api('get',{handId:hand.handId}),{status:404});
});
test('failed identity refresh cannot queue unpinned work; a mismatching 200 response cannot adopt another account',async () => {
  const {env,service,storage,pending,restart}=setup(), {account:a}=await service.login(), hand=settlement();
  env.owner='B';env.online=false;await assert.rejects(service.session(true));
  await assert.rejects(service.api('save',{hand}));assert.deepEqual(pending(),[]);
  const cold=restart();await assert.rejects(cold.session(true));assert.equal(cold.currentTag(),'');await assert.rejects(cold.api('table-get',{},a));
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
for (const trigger of ['foreground','settings']) test(`${trigger} repairs a server-owned archive without replaying the local queue`,async () => {
  const {env,service,live,page,rows,storage,wx}=setup(), notices=[];let app;
  wx.showModal=o=>notices.push(o.content);
  new Function('App','wx','require',source('app.js'))(o=>{app=o;},wx,path=>path.endsWith('service')?service:path.endsWith('live')?live:{cloudEnv:'test'});
  app.onLaunch(); await app.onShow();assert.deepEqual(env.calls,[]);assert.equal(env.wxLogins,0);
  const {account}=await service.login(), stale=settlement(), key=`poker:pending:${account}:${stale.handId}`;
  storage.set(key,stale);
  const {version,hand}=await service.api('table-start',{version:'',requestId:arena.uuid(),stack:100,seatMode:'utg'});
  env.archiveDown=true;
  try { await service.api('table-end',{version,handId:hand.handId,requestId:arena.uuid()}); } catch(e) { assert.equal(e.status,503); }
  assert.equal(rows.get('poker_hands').size,0); env.archiveDown=false;
  if (trigger==='foreground') {
    await app.onShow(); assert.deepEqual(env.calls.slice(-2).map(c=>c.route),['session','table-get']);
    assert.match(notices[0],/旧版.*不会上传/);
    const before=env.calls.length; env.reconnect({isConnected:true}); await new Promise(r=>setImmediate(r));
    assert.equal(notices.length,1); assert.deepEqual(env.calls.slice(before).map(c=>c.route),['session','table-get']);
  } else {
    const settings=page('pages/settings/index');await settings.onShow();await settings.retry();assert.equal(env.calls.at(-1).route,'table-get');
  }
  assert.deepEqual([...rows.get('poker_hands').values()].map(r=>r.handId),[hand.handId]);
  assert.deepEqual(storage.get(key),stale); assert.ok(env.calls.every(c=>!['save','live-put','live-get'].includes(c.route)));
  env.owner='B';await app.onShow();assert.equal(env.calls.at(-1).route,'session');assert.equal(service.currentTag(),'');assert.equal(env.wxLogins,1);
});
test('entry point authenticates without injecting a model catalog and redacts SDK diagnostics',async () => {
  const {db,env}=setup(),entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url),req=createRequire(entry),exp={};
  const cloud={init(){},getWXContext:()=>({OPENID:'A'}),database:()=>db};
  const router={...req('./router'),dispatch(deps,event){assert.ok(!Object.hasOwn(deps,'modelOptions'));return dispatch(deps,event);}};
  new Function('exports','require',readFileSync(entry,'utf8'))(exp,p=>p==='wx-server-sdk'?cloud:p==='./router'?router:req(p));
  assert.equal((await exp.main({route:'session'})).status,401);
  const {data:{account,token}}=await exp.main({route:'login',input:{code:'wx-test'}});
  assert.deepEqual(await exp.main({route:'session',account,token}),{ok:true,data:{account}});
  const wrong=await exp.main({route:'stats',account:'someone-else',token}); assert.equal(wrong.status,401);
  env.dbDown=true; const error=await exp.main({route:'session',account,token});assert.equal(error.status,503);assert.doesNotMatch(error.error,/private-diagnostics/);
});
test('coach timer requires the trusted trigger source, name and no client identity',async()=>{
  const entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url),req=createRequire(entry),exp={};
  let ctx={}, runs=0;
  const cloud={init(){},getWXContext:()=>ctx,database:()=>({})};
  new Function('exports','require',readFileSync(entry,'utf8'))(exp,p=>p==='wx-server-sdk'?cloud:p==='./coach-worker'?{drainCoach:async()=>{runs++;}}:req(p));
  const timer={Type:'Timer',TriggerName:'pokerCoach',SOURCE:'wx_trigger'};
  for (ctx of [{},{OPENID:'A',SOURCE:'wx_client'},{SOURCE:'wx_client'},{OPENID:'A',SOURCE:'wx_trigger'}]) assert.equal((await exp.main(timer)).ok,false);
  ctx={SOURCE:'wx_trigger'};
  assert.equal((await exp.main({...timer,TriggerName:'other'})).ok,false);
  assert.equal((await exp.main({...timer,Type:'other'})).ok,false);
  assert.equal(runs,0);
  assert.deepEqual(await exp.main(timer),{ok:true}); assert.equal(runs,1);
});
test('all registered native pages load and expose their WXML event handlers',() => {
  const app=JSON.parse(source('app.json'));
  const paths=[...app.pages,...app.subpackages.flatMap(({root,pages})=>pages.map(p=>`${root}/${p}`))];
  assert.deepEqual(app.tabBar.list.map(({pagePath,text})=>[pagePath,text]),[
    ['pages/analysis/index','范围分析'],['pages/toolbox/index','工具箱'],['pages/arena/index','牌桌对战'],
    ['pages/exercise/index','专项练习'],['pages/data/index','我的数据']
  ]);
  assert.equal(app.pages[0],'pages/analysis/index'); assert.equal(paths.length,17);
  for (const {pagePath} of app.tabBar.list) assert.ok(app.pages.includes(pagePath));
  for (const path of paths) {
    let page; const req=createRequire(new URL(path+'.js',root));
    new Function('Page','require',source(path+'.js'))(p=>{page=p;},req);
    JSON.parse(source(path+'.json')); statSync(new URL(path+'.wxss',root));
    for (const match of source(path+'.wxml').matchAll(/\s(?:bind|catch):?[\w-]+="([\w$]+)"/g)) assert.equal(typeof page[match[1]],'function',`${path} ${match[1]}`);
  }
});
