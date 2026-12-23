const {cloudEnv} = require('../env');
const AUTH = 'poker:auth:v1';
// Only player-facing copy may cross into a page; diagnostics are separate from message.
const publicError = (message,fields) => Object.assign(Error(message),{userMessage:message},fields);
const unavailable = () => publicError('暂时无法连接，仍可使用离线练习。请稍后再试。');
const unauthorized = () => publicError('请先在「我的 → 登录微信账号」登录。', {status:401});
const changed = () => publicError('微信账号已变更，请重新登录。', {status:401});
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
// SDK 异常可能包含请求参数、账号或堆栈，诊断仅保留固定说明和可查日志的编号。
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
  const diagnostic = `${stage ? stage+'：' : ''}${reason}${code != null ? `（错误码 ${code}）` : ''}${ref}`;
  return publicError(/timed?[_ ]?out|超时/i.test(detail) ? '等待超时，结果尚未确认。请稍后重试。' : '暂时无法连接，请检查网络后重试。',{cloudFailure:true,diagnostic});
}
// Errors from older deployments may only have prose; never forward that prose to a view.
function failureMessage(route,{status,code,error} = {}) {
  if (status === 401) return error === '请从微信小程序进入，未取得微信身份。' ? '请从微信重新打开小程序后再试。' : '请重新登录微信账号。';
  if (status === 413) return '作答内容过长，请合并相近的下注尺度后再试。本次未使用练习额度。';
  if (code === 'CAPACITY') return '近期练习次数较多，请稍后再试。';
  if (status === 429 || /额度已用完/.test(error)) return '练习额度暂不可用，请稍后再试。';
  if (code === 'UNCERTAIN' || /无法确认结果/.test(error)) return '结果尚未确认，可能已使用一次额度。请勿重复提交。';
  if (code === 'CONFIG') return '所选位置无法形成这个局面，请调整位置或底池类型。';
  if (code === 'MOVE' || code === 'INPUT') return '请检查练习条件和行动选项后再试。';
  if (code === 'KEY') return '本题暂无解析，请重新抽题。本次不消耗练习额度。';
  if (code === 'BANK') return '题库暂不可用，请稍后重试。本次不消耗练习额度。';
  if (code === 'PENDING') return '上一步的结果尚未确认，请稍后重试这一步。';
  if (code === 'OUTPUT') return '本次未能生成结果，原进度未变。请稍后重试。';
  if (status === 410 && route.startsWith('exercise-')) return '本题无法继续，请开始新题。';
  if (status === 404) return '未找到这条记录，请返回后重新选择。';
  if (status === 409) return '进度已变化，请重新读取。';
  if (status === 504) return '等待超时，请稍后重试。';
  if (route === 'profile-set' && status === 400) return '昵称未能保存，请检查后重试。';
  if (route.startsWith('range-builder-')) return '在线练习暂不可用，可稍后重试或先做离线示例。';
  return '暂时无法完成，请稍后重试。';
}
async function invoke(route,input,a) {
  if (!ready()) throw unavailable();
  let result;
  try { ({result} = await wx.cloud.callFunction({name:'poker',data:{route,input,...(a && {account:a.account,token:a.token})},config:{env:cloudEnv}})); }
  catch (err) { throw cloudFailure(err,route === 'session' && !a ? 'probe' : route); }
  if (!result?.ok) throw publicError(failureMessage(route,result || {}),{status:result?.status,
    guestSession:route === 'session' && !a && result?.status === 401 && result.error === '微信账号已变更或尚未登录。',
    ...((route.startsWith('exercise-') || route.startsWith('range-builder-')) && {retry:result?.retry})});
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
  if (!ready()) throw unavailable();
  if (cached()) throw publicError('请先退出当前账号。');
  const attempt = ++generation;
  const code = await new Promise((resolve,reject) => wx.login({success:r => r.code ? resolve(r.code) : reject(publicError('微信登录未完成，请重试。')),fail:()=>reject(publicError('微信登录失败，请重试。'))}));
  if (attempt !== generation) throw changed();
  const data = await invoke('login',{...profile,code});
  if (attempt !== generation) throw changed();
  if (!valid(data)) throw publicError('微信登录未完成，请重试。');
  const record = {account:data.account,token:data.token,expiresAt:data.expiresAt};
  wx.setStorageSync(AUTH,record); localState = {}; auth = record; verified = true; needsCheck = false;
  return data;
}
async function logout() {
  const a = cached();
  forget(Boolean(a));
  if (a) {
    try { await invoke('logout',{},a); }
    catch (e) { if (e.status !== 401) throw publicError('已在此设备退出，账号的退出状态暂未确认。'); }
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
    if (err.guestSession) return '';
    throw err;
  }
  throw publicError('暂时无法确认登录状态，请稍后重试。');
}
async function api(route,input = {},expectedTag) {
  if (route === 'login' || route === 'logout') throw Error('请在微信账号页面登录或退出。');
  const a = cached();
  if (!a) throw unauthorized();
  if (expectedTag !== undefined && a.account !== expectedTag) throw changed();
  if (route === 'save' || route === 'live-get' || route === 'live-put') {
    throw Object.assign(Error('旧版牌局无法续玩，请重新开局。'),{status:410});
  }
  await session();
  return protectedCall(route,input,a);
}
module.exports = {api,session,checkConnection,login,logout,localSessionState,hasSession:() => Boolean(cached()),currentTag,ready};
