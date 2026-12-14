const {preference,putPreference} = require('./prefs');
const auth = require('./account');
const {retired} = require('./live');
const {table} = require('./table');
const rewarded = require('./rewarded');
const tableRoutes = new Set(['table-get','table-start','table-act','table-next','table-end']);
const historyRoutes = new Set(['list','get','stats','opportunities','notebook-add','notebook-remove','notebook-list','notebook-prompt','notebook-reveal','drill-list','drill-prompt','drill-reveal']);
const positions = new Set(['utg','hj','co','btn','sb']);
class RouteError extends Error {
  constructor(message,status = 400) { super(message); this.status = status; }
}
async function dispatch({db,openid,history,ai,modelOptions}, event) {
  if (!openid) throw new RouteError('请从微信小程序进入，未取得微信身份。',401);
  const {route,input = {},account,token} = event || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RouteError('请求格式无效。');
  if (route === 'login') return auth.login(db,openid,input);
  // Default deny: new business routes must pass the same gate as existing ones.
  const tag = auth.accountTag(openid);
  if (account !== tag) throw new RouteError('微信账号已变更或尚未登录。',401);
  await auth.authenticate(db,openid,token);
  if (route === 'session') return {account:tag};
  if (route === 'logout') return auth.logout(db,token);
  if (route === 'account') return auth.account(db,openid);
  if (route === 'checkin') return auth.checkin(db,openid);
  if (route === 'ad-status') return rewarded.status(db,openid,input);
  if (route === 'ad-begin') return rewarded.begin(db,openid,input);
  if (route === 'ad-cancel') return rewarded.cancel(db,openid,input);
  if (route === 'ad-claim') return rewarded.claim(db,openid,input);
  if (route === 'profile-set') return auth.updateProfile(db,openid,input);
  if (route === 'live-get' || route === 'live-put' || route === 'save') return retired();
  if (tableRoutes.has(route)) return table({db,openid,ai,history},route,input);
  if (route === 'prefs-get') return {presets:await preference(db,openid,'range')};
  if (route === 'prefs-set') {
    const p = input.presets;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.entries(p).some(([k,v]) => !positions.has(k) || typeof v !== 'string' || v.length > 4096)) throw new RouteError('位置预设无效。');
    await putPreference(db,openid,'range',p); return {ok:true};
  }
  if (route === 'ai-config') {
    const catalog = modelOptions(), prefs = await preference(db,openid,'ai');
    return {...catalog,settings:prefs.enabled === true ? {enabled:true,...catalog.default} : {enabled:false}};
  }
  if (route === 'ai-settings') {
    const {enabled,provider,model} = input;
    if (typeof enabled !== 'boolean' || (enabled && !modelOptions().options.some(o=>o.provider===provider && o.model===model))) throw new RouteError('该模型尚未配置。');
    await putPreference(db,openid,'ai',{enabled});
    return {settings:enabled ? {enabled,provider,model} : {enabled}};
  }
  if (route === 'ai') {
    if (input.kind !== 'range' && input.kind !== 'recommend') return retired();
    const settings = await preference(db,openid,'ai');
    if (settings.enabled !== true) throw new RouteError('当前为离线模式；可在「我的数据 → 模型设置」启用云端 API。');
    return ai(db,openid,input);
  }
  if (!historyRoutes.has(route)) throw new RouteError('不支持的训练操作。');
  return history(db,openid,route,input);
}
module.exports = {dispatch,RouteError};
