const {cloudEnv} = require('../env');
const AUTH = 'poker:auth:v1';
const unauthorized = () => Object.assign(Error('请先在「我的数据 → 微信账号」登录。'), {status:401});
const changed = () => Object.assign(Error('微信账号已变更，请重新登录。'), {status:401});
let auth, verified = false, needsCheck = true, checking, generation = 0;
// Ephemeral state shared across native tabs. Old pages keep only their old scope.
let localState = {};
function localSessionState() { cached(); return localState; }
function ready() { return Boolean(cloudEnv && wx.cloud); }
function valid(a) {
  return a && /^[0-9a-f]{32}$/.test(a.account) && typeof a.token === 'string' && a.token && Number.isFinite(a.expiresAt) && a.expiresAt > Date.now();
}
function forget(redirect) {
  ++generation; localState = {}; auth = null; verified = false; needsCheck = true; checking = null;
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
  if (!result?.ok) throw Object.assign(Error(result?.error || '云端操作未完成。'),{status:result?.status},
    (route.startsWith('exercise-') || route.startsWith('range-builder-')) && {retry:result?.retry});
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
  wx.setStorageSync(AUTH,record); localState = {}; auth = record; verified = true; needsCheck = false;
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
async function api(route,input = {},expectedTag) {
  if (route === 'login' || route === 'logout') throw Error('请在微信账号页面登录或退出。');
  const a = cached();
  if (!a) throw unauthorized();
  if (expectedTag !== undefined && a.account !== expectedTag) throw changed();
  if (route === 'save' || route === 'live-get' || route === 'live-put') {
    throw Object.assign(Error('旧版牌桌同步已停用，请使用云端牌桌。'),{status:410});
  }
  await session();
  return protectedCall(route,input,a);
}
module.exports = {api,session,login,logout,localSessionState,hasSession:() => Boolean(cached()),currentTag,ready};
