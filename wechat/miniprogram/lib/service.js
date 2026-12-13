const {cloudEnv} = require('../env');
const AUTH = 'poker:auth:v1', prefix = tag => `poker:pending:${tag}:`;
const unauthorized = () => Object.assign(Error('请先在「我的数据 → 微信账号」登录。'), {status:401});
const changed = () => Object.assign(Error('微信账号已变更，请重新登录。'), {status:401});
const flushes = new Map();
let auth, verified = false, needsCheck = true, checking, generation = 0;
function ready() { return Boolean(cloudEnv && wx.cloud); }
function valid(a) {
  return a && /^[0-9a-f]{32}$/.test(a.account) && typeof a.token === 'string' && a.token && Number.isFinite(a.expiresAt) && a.expiresAt > Date.now();
}
function forget(redirect) {
  ++generation; auth = null; verified = false; needsCheck = true; checking = null;
  wx.removeStorageSync(AUTH);
  // Discard pages showing the last owner's private data, not their pending writes.
  if (redirect) wx.reLaunch({url:'/pages/data/index'});
}
function cached() {
  if (auth === undefined) auth = wx.getStorageSync(AUTH) || null;
  if (auth && !valid(auth)) forget(verified);
  return auth;
}
function currentTag() { const a = cached(); return verified && a ? a.account : ''; }
function assertCurrent(a) { if (cached() !== a || !a) throw changed(); }
async function invoke(route,input,a) {
  if (!ready()) throw Error('尚未配置微信云开发，离线训练可用。');
  let result;
  try { ({result} = await wx.cloud.callFunction({name:'poker',data:{route,input,...(a && {account:a.account,token:a.token})},config:{env:cloudEnv}})); }
  catch { throw Error('无法连接云服务，请检查网络或云环境。'); }
  if (!result?.ok) throw Object.assign(Error(result?.error || '云端操作未完成。'),{status:result?.status});
  return result.data;
}
async function protectedCall(route,input,a) {
  assertCurrent(a);
  let data;
  try { data = await invoke(route,input,a); }
  catch (e) { if (e.status === 401 && auth === a) forget(true); throw e; }
  assertCurrent(a);
  if ((route === 'session' || route === 'account') && data?.account !== a.account) { forget(true); throw changed(); }
  return data;
}
async function login(profile = {}) {
  if (!ready()) throw Error('尚未配置微信云开发，离线训练可用。');
  if (cached()) throw Error('请先退出当前账号。');
  const attempt = ++generation;
  const code = await new Promise((resolve,reject) => wx.login({success:r => r.code ? resolve(r.code) : reject(Error('未取得微信登录凭据。')),fail:()=>reject(Error('微信登录失败，请重试。'))}));
  if (attempt !== generation) throw changed();
  const data = await invoke('login',{...profile,code});
  if (attempt !== generation) throw changed();
  if (!valid(data)) throw Error('未取得有效微信登录信息。');
  const record = {account:data.account,token:data.token,expiresAt:data.expiresAt};
  wx.setStorageSync(AUTH,record); auth = record; verified = true; needsCheck = false;
  return data;
}
async function logout() {
  const a = cached();
  forget(Boolean(a));
  if (a) {
    try { await invoke('logout',{},a); }
    catch (e) { if (e.status !== 401) throw Error('已在本机退出，未能通知云端。'); }
  }
}
async function session(refresh = false) {
  const a = cached();
  if (!a) throw unauthorized();
  if (checking) return checking;
  if (verified && !refresh && !needsCheck) return a.account;
  needsCheck = true;
  // Cache a single verification per credential. Never take identity from its response.
  const work = protectedCall('session',{},a).then(() => {
    assertCurrent(a); verified = true; needsCheck = false; return a.account;
  }).finally(() => { if (checking === work) checking = null; });
  checking = work; return work;
}
function enqueueHand(tag,hand) {
  if (!tag || currentTag() !== tag) throw changed();
  if (!hand?.handId || typeof hand.handId !== 'string') throw Error('牌局编号无效。');
  try { wx.setStorageSync(prefix(tag) + hand.handId,hand); }
  catch { throw Error('本机无法缓存本手，请检查剩余空间后重试。'); }
}
function confirmSave(data) {
  if (data?.saved !== true) throw Object.assign(Error('云端尚未确认保存本手。'),{status:503});
}
async function retrySaves(expectedTag) {
  const a = cached(), tag = await session(); assertCurrent(a);
  if (expectedTag !== undefined && expectedTag !== tag) throw changed();
  if (flushes.has(a)) return flushes.get(a);
  const work = (async () => {
    for (const key of wx.getStorageInfoSync().keys.filter(k => k.startsWith(prefix(tag)))) {
      assertCurrent(a);
      const hand = wx.getStorageSync(key);
      if (!hand) continue;
      confirmSave(await protectedCall('save',{hand},a)); assertCurrent(a); wx.removeStorageSync(key);
    }
  })().finally(() => flushes.delete(a));
  flushes.set(a,work); return work;
}
async function api(route,input = {},expectedTag) {
  if (route === 'login' || route === 'logout') throw Error('请在微信账号页面登录或退出。');
  const a = cached();
  if (!a) throw unauthorized();
  if (expectedTag !== undefined && a.account !== expectedTag) throw changed();
  const pinnedSave = route === 'save' && expectedTag !== undefined;
  if (pinnedSave) enqueueHand(expectedTag,input.hand); // synchronous, even if verification or upload fails
  let sending = false;
  try {
    await session(); assertCurrent(a); sending = true;
    const data = await protectedCall(route,input,a); assertCurrent(a);
    if (route === 'save') { confirmSave(data); wx.removeStorageSync(prefix(a.account) + input.hand.handId); }
    return data;
  } catch (e) {
    if (pinnedSave && e.status === 400 && auth === a) wx.removeStorageSync(prefix(a.account) + input.hand.handId);
    if (route === 'save' && (!e.status || e.status >= 500) && (pinnedSave || (sending && auth === a))) {
      if (!pinnedSave) enqueueHand(a.account,input.hand);
      throw Error('尚未保存到云端，已加入本账号的本机重试队列。');
    }
    throw e;
  }
}
module.exports = {api,session,login,logout,hasSession:() => Boolean(cached()),currentTag,enqueueHand,retrySaves,ready};
