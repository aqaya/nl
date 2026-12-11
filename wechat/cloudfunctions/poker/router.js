const {createHash} = require('crypto');
const historyRoutes = new Set(['save','list','get','stats','opportunities','notebook-add','notebook-remove','notebook-list','notebook-prompt','notebook-reveal','drill-list','drill-prompt','drill-reveal']);
const positions = new Set(['utg','hj','co','btn','sb']);
const hash = s => createHash('sha256').update(s).digest('hex').slice(0,32);
class RouteError extends Error {
  constructor(message,status = 400) { super(message); this.status = status; }
}
async function preference(db,owner,type) {
  const rows = await db.collection('poker_prefs').where({_id:hash(`${type}:${owner}`),owner}).limit(1).get();
  return rows.data[0]?.value || {};
}
async function putPreference(db,owner,type,value) {
  await db.collection('poker_prefs').doc(hash(`${type}:${owner}`)).set({data:{owner,value}});
}
async function dispatch({db,openid,history,ai,modelOptions}, event) {
  if (!openid) throw new RouteError('请从微信小程序进入，未取得微信身份。');
  const {route,input = {},account} = event || {};
  const tag = hash(`wx:${openid}`);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RouteError('请求格式无效。');
  if (route === 'session') return {account:tag};
  if (account !== tag) throw new RouteError('微信账号已变更，请重新进入页面。');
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
