import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const pageURL = new URL('./wechat/miniprogram/pages/data/account.js',import.meta.url);
const source = readFileSync(pageURL,'utf8'), req = createRequire(pageURL);
const A = 'a'.repeat(32), B = 'b'.repeat(32), tick = () => new Promise(r => setImmediate(r));
const failure = status => Object.assign(Error('名额不足或请求失败'),{status});
function gate() { let resolve,reject; const promise = new Promise((y,n) => {resolve=y; reject=n;}); return {promise,resolve,reject}; }
function setup() {
  const calls = [], ads = [], storage = new Map(), receipts = new Set();
  const env = {tag:A, remaining:3}, hooks = {}, count = route => calls.filter(c => c.route === route);
  let serial = 0;
  const service = {currentTag:() => env.tag,hasSession:() => !!env.tag,
    login:async () => ({account:env.tag=A,profile:{},wallet:{balance:0}}),logout:async () => { env.tag=''; },
    api:async (route,input,tag) => {
      calls.push({route,input,tag}); assert.equal(tag,env.tag);
      if (hooks[route]) return hooks[route](input,tag);
      switch (route) {
        case 'account': return {account:tag,profile:{},wallet:{balance:receipts.size*10}};
        case 'checkin': return {balance:20,granted:20};
        case 'ad-status': return {enabled:true,reward:10,remaining:env.remaining,limit:3};
        case 'ad-begin': return {intentId:(++serial).toString(16).padStart(48,'0'),adUnitId:'mock-unit'};
        case 'ad-cancel': return {ok:true};
        case 'ad-claim': {
          assert.ok([...storage.values()].includes(input.intentId),'must persist before sending');
          const already = receipts.has(input.intentId); receipts.add(input.intentId); if (!already) env.remaining--;
          return {granted:10,already};
        }
        default: throw Error('unexpected route '+route);
      }
    }};
  const wx = {getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    createRewardedVideoAd(options) {
      assert.equal(options.adUnitId,'mock-unit'); assert.equal(options.multiton,true);
      const ad = {shown:0, onClose(fn){this.close=fn;},onError(fn){this.error=fn;},
        offClose(fn){assert.equal(fn,this.close);this.close=null;},offError(fn){assert.equal(fn,this.error);this.error=null;},
        load:()=>env.load?.promise || Promise.resolve(),show(){this.shown++;return env.show?.promise || Promise.resolve();}};
      ads.push(ad); return ad; // WeChat SDK versions need not expose destroy().
    }};
  function page() {
    let ui; new Function('Page','require','wx','getApp',source)(p=>{ui={...p,data:{...p.data},setData(v){Object.assign(this.data,v);}};},
      path=>path.endsWith('/service') ? service : req(path),wx,()=>({retryPending(){}}));
    ui.onLoad(); return ui;
  }
  return {env,wx,page,calls,count,ads,storage,hooks,receipts};
}

test('availability is optional: guest, login, status outage, stale response, quota and unsupported SDK',async () => {
  const {env,page,hooks,ads,count,wx}=setup(), ui=page(), pending=gate(); env.tag='';
  await ui.onShow(); await ui.watchAd(); assert.equal(count('ad-status').length,0);
  hooks['ad-status']=()=>pending.promise;
  await ui.login(); await ui.checkin(); assert.equal(ui.data.wallet.balance,20); assert.equal(ui.data.busy,false);
  hooks['ad-status']=()=>{throw failure(503);}; await ui.refresh(); await ui.watchAd(); assert.equal(ui.data.adEnabled,false);
  delete hooks['ad-status']; env.remaining=0; await ui.refresh();
  pending.resolve({enabled:true,reward:10,limit:3,remaining:3}); await tick(); await ui.watchAd();
  assert.equal(count('ad-begin').length,0); assert.equal(ads.length,0); assert.equal(ui.data.adRemaining,0);
  delete wx.createRewardedVideoAd; const old=page(); await old.onShow(); assert.equal(old.data.adEnabled,false);
});

test('show resolution and foreground refresh do not unlock, replay, or grant; only this instance’s explicit completion counts',async () => {
  const {page,ads,count,env}=setup(),ui=page(); env.show=gate(); await ui.onShow();
  const showing=ui.watchAd(); await ui.watchAd(); await tick(); const [ad]=ads, close=ad.close, error=ad.error;
  ui.onHide(); await ui.onShow(); env.show.resolve(); await showing; await ui.watchAd();
  assert.equal(ad.shown,1); assert.equal(ui.data.adBusy,true); assert.equal(count('ad-begin').length,1); assert.equal(count('ad-claim').length,0);
  const done=close({isEnded:true}); close({isEnded:true}); error(); await done;
  assert.equal(ad.close,null); assert.equal(ad.error,null); assert.equal(count('ad-claim').length,1); assert.equal(count('ad-cancel').length,0);
  assert.equal(ui.data.wallet.balance,10); assert.equal(ui.data.adRemaining,2); assert.equal(ui.data.adBusy,false);
  await ui.watchAd(); close({isEnded:true}); error(); assert.equal(ui.data.adBusy,true); assert.equal(count('ad-claim').length,1);
  ads[1].close({isEnded:false}); assert.equal(count('ad-cancel').length,1);
});

test('missing/ambiguous close, no fill, load/show rejection release each original intent and detach listeners',async () => {
  const {page,ads,count,env}=setup(),ui=page(); await ui.onShow();
  for (const kind of ['missing','truthy','error','load','show']) {
    env.load=gate(); env.show=gate(); const watching=ui.watchAd(); await tick(); const ad=ads.at(-1), close=ad.close;
    if (kind==='error') ad.error({errCode:1004});
    if (kind==='load') env.load.reject(Error('no fill')); else env.load.resolve();
    await tick(); if (kind==='show') env.show.reject(Error('cannot show')); else env.show.resolve(); await watching;
    if (kind==='missing') close(); if (kind==='truthy') close({isEnded:1}); close({isEnded:true});
    assert.equal(ad.close,null); assert.equal(ad.error,null); assert.equal(ui.data.adBusy,false);
  }
  assert.equal(count('ad-begin').length,5); assert.equal(new Set(count('ad-cancel').map(c=>c.input.intentId)).size,5);
  assert.equal(count('ad-claim').length,0);
});

test('lost begin response retries the same attempt, late begin on unload is cancelled without creating an ad',async () => {
  const {page,ads,hooks,count}=setup(),ui=page(); await ui.onShow(); hooks['ad-begin']=()=>{throw Error('offline');};
  await ui.watchAd(); ui.onUnload(); const reopened=page(); await reopened.onShow();
  assert.equal(count('ad-begin').length,1); const late=gate(); hooks['ad-begin']=()=>late.promise;
  const retry=reopened.watchAd(); reopened.onUnload(); reopened.setData=()=>assert.fail('unloaded page update');
  late.resolve({intentId:'d'.repeat(48),adUnitId:'mock-unit'}); await retry;
  const attempts=count('ad-begin').map(c=>c.input.attemptId); assert.match(attempts[0],/^[0-9a-f]{32}$/); assert.deepEqual(attempts,[attempts[0],attempts[0]]);
  assert.deepEqual(count('ad-cancel'),[{route:'ad-cancel',tag:A,input:{intentId:'d'.repeat(48)}}]); assert.equal(ads.length,0);
});

test('hide while loading never shows later; switching account during playback or startup cannot claim or show',async () => {
  const {page,ads,count,env,hooks}=setup(),ui=page(); await ui.onShow(); env.load=gate(); const launch=ui.watchAd(); await tick();
  const stale=ads[0].close; ui.onHide(); await ui.onShow(); await ui.watchAd(); assert.equal(count('ad-begin').length,1);
  env.load.resolve(); await launch; stale({isEnded:true});
  assert.equal(ads[0].shown,0); assert.equal(count('ad-cancel').length,1);
  await ui.watchAd(); env.tag=B; ads[1].close({isEnded:true}); assert.equal(ads[1].close,null);
  await ui.onShow(); const late=gate(); hooks['ad-begin']=()=>late.promise; const switched=ui.watchAd(); env.tag=A;
  await ui.onShow(); late.resolve({intentId:'e'.repeat(48),adUnitId:'mock-unit'}); await switched;
  assert.equal(count('ad-claim').length,0); assert.equal(count('ad-cancel').length,1); assert.equal(ads.length,2);
});

test('lost claim receipt stays with its owner across logout and restart; manual idempotent confirmation refreshes wallet and quota',async () => {
  const {page,ads,storage,hooks,count,env,receipts}=setup(),ui=page(); await ui.onShow(); await ui.watchAd();
  hooks['ad-claim']=({intentId})=>{assert.deepEqual([...storage.values()],[intentId]); receipts.add(intentId); env.remaining--; throw failure(503);};
  await ads[0].close({isEnded:true}); const [id]=storage.values(); assert.match(id,/^[0-9a-f]{48}$/);
  await ui.watchAd(); assert.equal(count('ad-begin').length,1); assert.equal(ui.data.adPending,true); await ui.logout(); ui.onUnload();
  env.tag=B; const other=page(); await other.onShow(); await other.confirmAd(); assert.equal(other.data.adPending,false); other.onUnload();
  env.tag=A; const restored=page(); await restored.onShow(); assert.equal(restored.data.adPending,true); assert.equal(count('ad-claim').length,1);
  delete hooks['ad-claim']; await restored.confirmAd(); assert.deepEqual(count('ad-claim').map(c=>[c.tag,c.input.intentId]),[[A,id],[A,id]]);
  assert.equal(storage.size,0); assert.equal(restored.data.wallet.balance,10); assert.equal(restored.data.adRemaining,2); assert.equal(env.remaining,2);
});

test('claim in flight at unload is never cancelled; late replies cannot erase pending work or update the next account',async () => {
  const {page,ads,env,hooks,count,storage}=setup(),ui=page(),late=gate(); await ui.onShow(); await ui.watchAd();
  hooks['ad-claim']=()=>late.promise; const close=ads[0].close,claim=close({isEnded:true}); await ui.confirmAd();
  ui.onUnload(); ui.setData=()=>assert.fail('late update'); env.tag=B; const other=page(); await other.onShow();
  close({isEnded:true}); late.resolve({granted:10,already:false}); await claim;
  assert.equal(storage.size,1); assert.equal(count('ad-claim').length,1); assert.equal(count('ad-cancel').length,0); assert.equal(other.data.adPending,false);
});

test('finished close before show settles wins over late SDK errors and concurrent check-in',async () => {
  const {page,env,ads,hooks,count}=setup(),ui=page(), checkin=gate(); env.show=gate(); await ui.onShow();
  const showing=ui.watchAd(); await tick(); hooks.checkin=()=>checkin.promise; const checking=ui.checkin();
  const [ad]=ads, error=ad.error, claim=ad.close({isEnded:true}); error(); env.show.reject(Error('late SDK failure'));
  await showing; await claim; assert.equal(ui.data.busy,true); assert.equal(count('ad-cancel').length,0);
  hooks.account=()=>({account:A,profile:{},wallet:{balance:30}}); checkin.resolve({balance:20,granted:20}); await checking;
  assert.equal(ui.data.wallet.balance,30); assert.equal(count('ad-claim').length,1);
});

test('unload while showing cancels once and ignores queued SDK callbacks',async () => {
  const {page,env,ads,count,storage}=setup(),ui=page(); env.show=gate(); await ui.onShow();
  const watching=ui.watchAd(); await tick(); const [ad]=ads, close=ad.close, error=ad.error;
  ui.onUnload(); ui.setData=()=>assert.fail('late update'); env.show.resolve(); await watching; close({isEnded:true}); error();
  assert.equal(ad.close,null); assert.equal(ad.error,null); assert.equal(count('ad-cancel').length,1);
  assert.equal(count('ad-claim').length,0); assert.equal(storage.size,0);
});

test('storage failure, ambiguous ACK and identity loss keep the original ID; terminal conflicts clear it',async () => {
  for (const status of [409,410]) {
    const {page,wx,hooks,count,ads,storage}=setup(),ui=page(); await ui.onShow(); await ui.watchAd();
    const save=wx.setStorageSync; wx.setStorageSync=()=>{throw Error('full');}; await ads[0].close({isEnded:true});
    assert.equal(count('ad-claim').length,0); assert.equal(ui.data.adPending,true); wx.setStorageSync=save;
    hooks['ad-claim']=()=>({}); await ui.confirmAd(); assert.equal(ui.data.adPending,true); const [id]=storage.values();
    hooks['ad-claim']=()=>{throw failure(401);}; await ui.confirmAd(); assert.equal(storage.size,1); assert.equal(ui.data.adTag,'');
    await ui.refresh(); hooks['ad-claim']=()=>{throw failure(status);}; await ui.confirmAd();
    assert.equal(storage.size,0); assert.equal(ui.data.adBusy,false); assert.equal(ui.data.adPending,false);
    assert.deepEqual(count('ad-claim').map(c=>c.input.intentId),[id,id,id]);
  }
});
