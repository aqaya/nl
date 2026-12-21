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
// SDK 异常可能包含请求参数、账号或堆栈，只展示固定说明和可查日志的编号。
function cloudFailure(err,route) {
  const detail = [err?.errMsg,err?.message,err?.code,err?.errCode,typeof err === 'string' ? err : ''].join(' ');
  const code = [err?.errCode,err?.code,detail.match(/errcode\s*[:=]\s*(-?\d+)/i)?.[1]].find(v => /^-?\d{1,9}$/.test(v));
  const id = err?.requestID || err?.requestId || detail.match(/request[_ ]?id\s*[:=]\s*([a-f\d-]{36})\b/i)?.[1];
  const ref = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ? ` RequestId: ${id}` : '';
  let reason = '无法连接云服务，请检查网络和 poker 云函数日志。';
  if (/cannot find module|module_not_found|cannot find package/i.test(detail)) reason = 'poker 云函数缺少模块，请完整上传并选择云端安装依赖。';
  else if (/writeRuntimeFile|code exit unexpected|runtime exited|init(?:runtime|function) failed/i.test(detail)) reason = 'poker 云函数启动或运行异常，请检查云端运行时和启动日志。';
  else if (/function[_ ]?not[_ ]?found|function .*does not exist|云函数不存在/i.test(detail)) reason = '当前环境找不到 poker 云函数，请核对云环境和函数名。';
  else if (/invalid[_ ]?env|env(?:ironment)?[_ ]?not[_ ]?found|环境不存在/i.test(detail)) reason = '云环境不可用，请核对小程序 AppID 和 cloudEnv。';
  else if (/timed?[_ ]?out|超时/i.test(detail)) reason = '等待 poker 云函数响应超时，尚未确认执行结果。';
  const stage = {probe:'云连接检查', session:'登录校验', 'range-builder-question':'模型出题', 'range-builder-review':'模型点评'}[route];
  return Object.assign(Error(`${stage ? stage+'：' : ''}${reason}${code != null ? `（错误码 ${code}）` : ''}${ref}`),{cloudFailure:true});
}
async function invoke(route,input,a) {
  if (!ready()) throw Error('尚未配置微信云开发，离线训练可用。');
  let result;
  try { ({result} = await wx.cloud.callFunction({name:'poker',data:{route,input,...(a && {account:a.account,token:a.token})},config:{env:cloudEnv}})); }
  catch (err) { throw cloudFailure(err,route === 'session' && !a ? 'probe' : route); }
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
async function checkConnection() {
  if (cached()) return session(true);
  // 游客只探测现有 session 路由。预期的云端 401 证明函数能响应，不建立会话。
  try { await invoke('session',{}); }
  catch (err) {
    if (err.status === 401 && err.message === '微信账号已变更或尚未登录。') return '';
    throw err;
  }
  throw Error('云端会话响应异常，请检查 poker 云函数版本。');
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
module.exports = {api,session,checkConnection,login,logout,localSessionState,hasSession:() => Boolean(cached()),currentTag,ready};
