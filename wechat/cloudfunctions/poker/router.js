const {preference,putPreference} = require('./prefs');
const auth = require('./account');
const live = require('./live');
const rewarded = require('./rewarded');
const historyRoutes = new Set(['save','list','get','stats','opportunities','notebook-add','notebook-remove','notebook-list','notebook-prompt','notebook-reveal','drill-list','drill-prompt','drill-reveal']);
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
  if (route === 'live-get') return live.get(db,openid);
  if (route === 'live-put') return live.put(db,openid,input);
  if (route === 'prefs-get') return {presets:await preference(db,openid,'range')};
  if (route === 'prefs-set') {
    const p = input.presets;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.entries(p).some(([k,v]) => !positions.has(k) || typeof v !== 'string' || v.length > 4096)) throw new RouteError('位置预设无效。');
    await putPreference(db,openid,'range',p); return {ok:true};
  }
  if (route === 'ai-config') return {...modelOptions(), settings:await preference(db,openid,'ai')};
  if (route === 'ai-settings') {
    const {enabled,provider,model} = input;
    if (typeof enabled !== 'boolean' || (enabled && !modelOptions().options.some(o=>o.provider===provider && o.model===model))) throw new RouteError('该模型尚未配置。');
    const value = enabled ? {enabled,provider,model} : {enabled:false};
    await putPreference(db,openid,'ai',value); return {settings:value};
  }
  if (route === 'ai') {
    const settings = await preference(db,openid,'ai');
    if (!settings.enabled) throw new RouteError('当前为离线模式；可在「我的数据 → 模型设置」启用云端 API。');
    return ai(db,openid,{...input,provider:settings.provider,model:settings.model});
  }
  if (!historyRoutes.has(route)) throw new RouteError('不支持的训练操作。');
  return history(db,openid,route,route === 'save' ? input.hand : input);
}
module.exports = {dispatch,RouteError};
