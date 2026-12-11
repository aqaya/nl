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
  const env = {owner:'A',online:true,relaunches:0};
  const db = {collection(name) {
    if (!rows.has(name)) rows.set(name,new Map());
    const t = rows.get(name);
    return {doc:_id => ({set:({data}) => t.set(_id,{...data,_id})}),add:({data}) => t.set(data._id,data),where:q => ({limit(n) { return {get:() => ({data:[...t.values()].filter(r => Object.entries(q).every(([k,v]) => r[k]===v)).slice(0,n)})}; }})};
  }};
  const call = (route,input,account) => dispatch({db,openid:env.owner,history,ai:()=>{throw Error('No network in integration tests');},modelOptions:()=>({options,default:options[0]})},{route,input,account});
  const wx = {cloud:{callFunction:async ({data:{route,input,account}}) => {
    if (!env.online) throw Error('Offline');
    try { return {result:{ok:true,data:await call(route,input,account)}}; } catch (err) { return {result:{ok:false,status:err.status,error:err.message}}; }
  }},reLaunch:()=>env.relaunches++,getStorageInfoSync:()=>({keys:[...storage.keys()]}),getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k)};
  const module = {exports:{}};
  new Function('module','require','wx',source('lib/service.js'))(module,()=>({cloudEnv:'test'}),wx);
  const service = module.exports;
  let page;
  new Function('Page','require',source('pages/settings/index.js'))(p=>{page={...p,data:{...p.data},setData(data){Object.assign(this.data,data);}};},()=>service);
  return {env,service,page,call,storage,rows,options};
}
test('settings picker consumes cloud catalog; selection belongs only to the current account',async () => {
  const {env,service,page,options,call} = setup();
  const tag = await service.session(); await page.onShow();
  assert.deepEqual(page.data.choices,[null,...options]); assert.equal(page.data.index,0);
  page.select({detail:{value:'1'}}); await page.save(); await page.onShow(); assert.equal(page.data.index,1);
  await assert.rejects(service.api('ai-settings',{enabled:true,model:'not-offered',provider:'minimax'}),/尚未配置/);
  env.owner='B'; await assert.rejects(call('ai-config',{},tag),/账号已变更/);
  await service.session(true); await page.onShow(); assert.equal(page.data.index,0); assert.equal(env.relaunches,1);
  env.owner='A'; await service.session(true); await page.onShow(); assert.equal(page.data.index,1);
});
test('arena settlement goes through service and router into history; only its owner retries offline saves',async () => {
  const {env,service,rows,storage} = setup();
  const h=arena.createHand({heroPos:'bb'}); arena.resign(h); const hand=h.result;
  await service.session(); env.online=false;
  await assert.rejects(service.api('save',{hand}),/本机重试队列/); assert.equal(storage.size,1);
  env.online=true; env.owner='B'; await service.session(true); await service.retrySaves();
  assert.equal(storage.size,1); assert.ok(!rows.has('poker_hands'));
  env.owner='A'; await service.session(true); await service.retrySaves();
  assert.equal(storage.size,0); const [row]=rows.get('poker_hands').values();
  assert.equal(row.owner,'A'); assert.equal(row.handId,hand.handId); assert.equal(row.net,-1);
  assert.deepEqual(await service.api('save',{hand}),{saved:true}); assert.equal(rows.get('poker_hands').size,1);
  await assert.rejects(service.api('save',{hand:{handId:hand.handId}}),/格式无效/); assert.equal(storage.size,0);
});
test('failed identity refresh does not cache new data under the last known account',async () => {
  const {env,service,storage} = setup();
  await service.session(); env.owner='B'; env.online=false;
  await assert.rejects(service.session(true));
  await assert.rejects(service.api('save',{hand:{handId:'unverified'}})); assert.equal(storage.size,0);
  env.online=true; await service.session(true); assert.equal(env.relaunches,1);
});
test('entry point returns real model catalog and never publishes unexpected SDK diagnostics',async () => {
  const entry=new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url), req=createRequire(entry), exp={};
  let unavailable=false;
  const cloud={init(){},getWXContext:()=>({OPENID:'A'}),database:()=>({collection(){
    if (unavailable) throw Error('内部服务异常: private-diagnostics');
    return {where:()=>({limit:()=>({get:()=>({data:[]})})})};
  }})};
  new Function('exports','require',readFileSync(entry,'utf8'))(exp,p=>p==='wx-server-sdk'?cloud:req(p));
  const {data:{account}}=await exp.main({route:'session'});
  const config=await exp.main({route:'ai-config',account}); assert.ok(Array.isArray(config.data.options));
  const wrong=await exp.main({route:'stats',account:'someone-else'}); assert.equal(wrong.ok,false); assert.match(wrong.error,/账号已变更/);
  unavailable=true; const error=await exp.main({route:'ai-config',account}); assert.equal(error.status,503); assert.doesNotMatch(error.error,/private-diagnostics/);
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
