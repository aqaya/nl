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
test('我的只汇总账号近 30 天战绩；访客、失败和切号不会显示旧数据', async () => {
  const {service,page,env} = setup(), ui = page('pages/data/index');
  ui.onLoad(); await ui.onShow();
  assert.equal(ui.data.phase,'guest'); assert.equal(ui.data.hands,null); assert.deepEqual(env.calls,[]);
  await service.login({nickname:'阿青'});
  const {last30} = createRequire(import.meta.url)('./wechat/miniprogram/pages/data/period.js');
  const tag = service.currentTag();
  service.api = async (route,input,owner) => {
    assert.equal(owner,tag);
    if (route === 'account') return {profile:{nickname:'阿青'}};
    assert.equal(route,'stats'); const {from,to} = last30(input.timeZone);
    return {...input,rows:[{period:from,hands:2,net:-3.4},{period:to,hands:1,net:4.5},{period:'1999-01-01',hands:200,net:999}]};
  };
  await ui.refresh(); assert.deepEqual(ui.data,{phase:'ready',nickname:'阿青',hands:3,net:'+1.1'});
  service.api = async () => { throw Error('offline'); };
  await ui.refresh(); assert.equal(ui.data.phase,'error'); assert.equal(ui.data.hands,null);
  let release; const gate = new Promise(ok => {release=ok;});
  service.api = async (route,input) => { await gate; return route==='account' ? {profile:{nickname:'旧账号'}} : {...input,rows:[]}; };
  const stale=ui.refresh(); await new Promise(ok=>setImmediate(ok)); ui.onHide(); await service.logout();
  await ui.onShow(); release(); await stale; assert.deepEqual(ui.data,{phase:'guest',nickname:'',hands:null,net:''});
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
  assert.match(source('pages/data/index.wxml'),/<navigator\b[^>]*url="\/pages\/settings\/index"[^>]*>\s*<text>牌局记录<\/text>/);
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
  assert.match(settings.data.message,/已检查当前牌桌.*历史牌局/); assert.equal(rows.has('poker_hands'),false);
  env.online=false; await assert.rejects(live.open(a),/检查网络后重试/);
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
function launchApp({wx,service,live}) {
  let app;
  new Function('App','wx','require',source('app.js'))(o=>{app=o;},wx,path=>path.endsWith('service')?service:path.endsWith('live')?live:{cloudEnv:'test'});
  app.onLaunch();
  return app;
}
test('未登录冷启动只提示一次，暂不登录提示限制，去登录跳转账号页而不自动授权',async()=>{
  for (const confirm of [false,true]) {
    const h=setup(), {wx,env}=h, dialogs=[], toasts=[], routes=[];
    wx.showModal=o=>dialogs.push(o); wx.showToast=o=>toasts.push(o.title); wx.navigateTo=o=>routes.push(o.url);
    const app=launchApp(h);
    await app.onShow({path:'pages/analysis/index'});
    assert.equal(dialogs.length,1);
    assert.match(dialogs[0].content,/牌桌对战.*在线出题.*需要登录.*范围分析.*离线练习/);
    dialogs[0].success({confirm});
    await app.onShow(); env.reconnect({isConnected:true});
    assert.equal(dialogs.length,1); assert.equal(env.wxLogins,0); assert.deepEqual(env.calls,[]);
    assert.deepEqual(routes,confirm?['/pages/data/account']:[]);
    assert.deepEqual(toasts,confirm?[]:['暂未登录，可继续离线练习']);
  }
});
test('已有会话或直接进入账号页不弹登录提示，未配置云服务仍可使用本地工具',async()=>{
  for (const mode of ['session','account','offline']) {
    const h=setup(), {wx,env,service}=h, toasts=[];
    wx.showModal=()=>assert.fail('不应提示重复登录'); wx.showToast=o=>toasts.push(o.title);
    if(mode==='session') await service.login();
    if(mode==='offline') wx.cloud=null;
    const app=launchApp(h);
    await app.onShow({path:mode==='account'?'pages/data/account':'pages/analysis/index'});
    assert.equal(env.wxLogins,mode==='session'?1:0);
    assert.deepEqual(toasts,mode==='offline'?['暂时无法登录，可先离线练习']:[]);
    if(mode==='session') assert.deepEqual(env.calls.map(c=>c.route),['login','session','table-get']);
    else assert.deepEqual(env.calls,[]);
  }
});
for (const trigger of ['foreground','settings']) test(`${trigger} repairs a server-owned archive without replaying the local queue`,async () => {
  const h=setup(), {env,service,live,page,rows,storage,wx}=h, notices=[];
  wx.showModal=o=>notices.push(o.content);
  const app=launchApp(h);
  await app.onShow();assert.deepEqual(env.calls,[]);assert.equal(env.wxLogins,0);
  assert.match(notices.shift(),/需要登录/);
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
test('云函数锁定微信 SDK 的 XML 依赖，避免 Node 16 加载要求 Node 22 的 sax 2.x',()=>{
  const dir=new URL('./wechat/cloudfunctions/poker/',import.meta.url);
  const read=name=>JSON.parse(readFileSync(new URL(name,dir),'utf8'));
  const {packages}=read('package-lock.json'), {dependencies}=read('package.json');
  assert.deepEqual(packages[''].dependencies,dependencies);
  assert.equal(packages['node_modules/wx-server-sdk'].version,dependencies['wx-server-sdk']);
  assert.match(dependencies.sax,/^1\.\d+\.\d+$/);
  const sax=Object.entries(packages).filter(([path])=>path.endsWith('/sax'));
  assert.deepEqual(sax.map(([path,pkg])=>[path,pkg.version]),[['node_modules/sax',dependencies.sax]]);
});
test('poker 入口隔离 SDK 和业务模块启动失败，只返回脱敏阶段码，恢复后重新校验身份',async t=>{
  const entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url),req=createRequire(entry);
  const logs=[];
  for (const level of ['info','error']) t.mock.method(console,level,(...args)=>logs.push(args.join(' ')));
  for (const stage of ['SDK_LOAD','SDK_INIT','WX_CONTEXT','MODULES']) {
    let fail=true, loads=0, ctx={OPENID:'A'};
    const check=at=>{if(fail && stage===at) throw Object.assign(Error('private-path'),{code:'MODULE_NOT_FOUND'});};
    const cloud={init(){check('SDK_INIT');},getWXContext(){check('WX_CONTEXT');return ctx;},database:()=>({})};
    const exp={};
    new Function('exports','require',readFileSync(entry,'utf8'))(exp,path=>{
      loads++; if(path==='wx-server-sdk'){check('SDK_LOAD');return cloud;}
      check('MODULES');return req(path);
    });
    assert.equal(loads,0);
    const res=await exp.main({route:'session',token:'private-token'});
    assert.equal(res.status,503); assert.equal(res.code,'BOOT_'+stage); assert.ok(res.error.includes(res.code));
    assert.doesNotMatch(JSON.stringify(res),/private/);
    await assert.rejects(exp.main({Type:'Timer',TriggerName:'pokerCoach'}),{message:res.code});
    fail=false; assert.equal((await exp.main({route:'session'})).status,401);
    const afterBoot=loads; ctx={}; assert.match((await exp.main({route:'session'})).error,/未取得微信身份/);
    assert.equal(loads,afterBoot);
  }
  assert.ok(logs.some(line=>line.includes('POKER_BOOT READY')));
  assert.doesNotMatch(logs.join(' '),/private/);
});
test('游客可主动检查云连接，不自动登录、不读取账号数据、不开放模型权限',async()=>{
  const {env,service,page,storage,rows}=setup();
  const p=page('tools/pages/builder/index'); p.onLoad(); p.onShow();
  assert.deepEqual(env.calls,[]);
  await p.checkCloud();
  assert.equal(p.data.error,''); assert.match(p.data.cloudCheck,/连接正常.*未登录/);
  assert.equal(p.data.cloudGuest,true); assert.equal(service.currentTag(),'');
  await p.modelQuestion(); assert.match(p.data.error,/请先.*登录/);
  assert.deepEqual(env.calls,[{route:'session',input:{}}]);
  assert.equal(env.wxLogins,0); assert.equal(storage.size,0); assert.equal(rows.size,0);
  env.owner=''; await p.checkCloud();
  assert.match(p.data.error,/从微信重新打开/); assert.equal(p.data.cloudCheck,'');
  env.online=false; await p.checkCloud();
  assert.match(p.data.error,/检查网络后重试/); assert.equal(p.data.cloudCheck,'');
  env.online=true; env.owner='A'; await service.login(); await p.checkCloud();
  assert.match(p.data.cloudCheck,/连接正常.*已登录/); assert.equal(p.data.cloudGuest,false);
});
test('连接检查强制验证会话，不调用模型；连接异常仅展示可操作提示',async()=>{
  const {wx,service,env,page}=setup(); await service.login();
  const p=page('tools/pages/builder/index'); p.onLoad(); p.onShow();
  await p.checkCloud(); assert.match(p.data.cloudCheck,/连接正常.*已登录/);
  assert.deepEqual(env.calls.map(c=>c.route),['login','session']);
  const id='3842dcc6-2943-4e98-b74d-774756f1a4cd', calls=[];
  let detail;
  wx.cloud.callFunction=async ({data})=>{
    calls.push(data);
    throw {errCode:-504002,errMsg:`cloud.callFunction:fail ${detail} RequestId: ${id} private-token`};
  };
  detail='145 code exit unexpected'; await p.modelQuestion();
  assert.match(p.data.error,/检查网络后重试/); assert.equal(p.data.cloudCheck,'');
  assert.doesNotMatch(p.data.error,/private-token|504002/); assert.equal(calls.length,1);
  await p.modelQuestion(); assert.equal(calls[0].input.requestId,calls[1].input.requestId);
  for(const msg of ['writeRuntimeFile','Cannot find module','FUNCTION_NOT_FOUND','INVALID_ENV','timeout','private-diagnostics']) {
    detail=msg; await p.checkCloud();
    assert.match(p.data.error,msg==='timeout' ? /超时.*稍后重试/ : /检查网络后重试/);
    assert.ok(!p.data.error.includes(id)); assert.ok(!p.data.error.includes(msg));
    assert.doesNotMatch(p.data.error,/private|504002|poker|cloudEnv/); assert.equal(p.data.busy,'');
  }
  assert.ok(calls.slice(2).every(c=>c.route==='session'));
});
test('缺少范围构建依赖不影响登录和会话，出题明确告知部署不完整',async()=>{
  const {db,service,env}=setup(); await service.login();
  const file=new URL('./wechat/cloudfunctions/poker/router.js',import.meta.url),req=createRequire(file),mod={exports:{}};
  new Function('module','require',readFileSync(file,'utf8'))(mod,path=>{
    if(path==='./range-builder-service') throw Object.assign(Error('private-path'),{code:'MODULE_NOT_FOUND'});
    return req(path);
  });
  await service.session(true);
  const event=env.calls.at(-1), run=route=>mod.exports.dispatch({db,openid:env.owner},{...event,route});
  assert.equal((await run('session')).account,service.currentTag());
  await assert.rejects(run('range-builder-question'),{status:503,message:/范围构建模块缺失/});
});
test('范围构建 BTN 4bet：小程序登录、模型出题经 poker 入口和供应商适配器返回 606 组',async t=>{
  const {db,wx,service,page}=setup(), entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url);
  const req=createRequire(entry), exp={}, cloud={init(){},getWXContext:()=>({OPENID:'A'}),database:()=>db};
  new Function('exports','require',readFileSync(entry,'utf8'))(exp,p=>p==='wx-server-sdk'?cloud:req(p));
  const routes=[];
  wx.cloud.callFunction=async ({name,data})=>{
    assert.equal(name,'poker'); routes.push(data.route);
    return {result:await exp.main(data)};
  };
  for (const [k,v] of Object.entries({MINIMAX_API_KEY:'test-only',POKER_AI_DAILY_LIMIT:'1',MINIMAX_ENDPOINT:undefined})) {
    const old=process.env[k]; if(v===undefined) delete process.env[k]; else process.env[k]=v;
    t.after(()=>{if(old===undefined) delete process.env[k]; else process.env[k]=old;});
  }
  const focus='按钮位面对盲位再加注', vendor=t.mock.method(globalThis,'fetch',async (_url,{body})=>{
    const prompt=JSON.parse(body).messages.at(-1).content;
    const {candidates}=JSON.parse(prompt.split('\n').at(-1));
    const text=JSON.stringify({choice:candidates[0].choice,focus});
    return Response.json({content:[{type:'thinking',thinking:'private'},{type:'text',text}],stop_reason:'end_turn'});
  });
  await service.login();
  const p=page('tools/pages/builder/index'); p.onLoad(); p.onShow();
  const kind=p.data.fields.find(f=>f.key==='kind');
  await p.configure({currentTarget:{dataset:{key:'kind'}},detail:{value:kind.ids.indexOf('4bet')}});
  await p.modelQuestion();
  assert.equal(p.data.error,''); assert.deepEqual(routes,['login','range-builder-question']);
  assert.equal(vendor.mock.callCount(),1); assert.equal(p.data.source,'在线练习'); assert.equal(p.data.focus,focus);
  const raises=p.data.scene.line.filter(e=>e.action==='raise');
  assert.equal(raises.length,2); assert.equal(raises[0].pos,'btn'); assert.equal(raises[0].to,2.5);
  assert.ok(['sb','bb'].includes(raises[1].pos)); assert.equal(p.data.stats.total,606);
  assert.deepEqual(p.data.presets.map(a=>a.id),['fold','call','raise','allin']);
  assert.equal(p.data.matrix.filter(c=>c.available).length,93);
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
    ['pages/exercise/index','专项练习'],['pages/data/index','我的']
  ]);
  assert.equal(app.pages[0],'pages/analysis/index'); assert.equal(paths.length,19);
  for (const detail of ['pages/data/stats','pages/data/faq']) assert.ok(app.pages.includes(detail));
  for (const {pagePath} of app.tabBar.list) assert.ok(app.pages.includes(pagePath));
  for (const path of paths) {
    let page; const req=createRequire(new URL(path+'.js',root));
    new Function('Page','require',source(path+'.js'))(p=>{page=p;},req);
    JSON.parse(source(path+'.json')); statSync(new URL(path+'.wxss',root));
    for (const match of source(path+'.wxml').matchAll(/\s(?:bind|catch):?[\w-]+="([\w$]+)"/g)) assert.equal(typeof page[match[1]],'function',`${path} ${match[1]}`);
  }
});
