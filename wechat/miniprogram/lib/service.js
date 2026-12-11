const {cloudEnv} = require('../env');
let account = '', connecting = null, verified = false;
const flushes = new Map();
function ready() { return Boolean(cloudEnv && wx.cloud); }
async function invoke(route,input,tag) {
  if (!ready()) throw Error('尚未配置微信云开发，离线训练可用。');
  let result;
  try { ({result} = await wx.cloud.callFunction({name:'poker',data:{route,input,account:tag},config:{env:cloudEnv}})); }
  catch { throw Error('无法连接云服务，请检查网络或云环境。'); }
  if (!result?.ok) throw Object.assign(Error(result?.error || '云端操作未完成。'),{status:result?.status});
  return result.data;
}
async function session(refresh = false) {
  if (connecting) return connecting;
  if (verified && !refresh) return account;
  verified = false;
  connecting = invoke('session',{},'').then(({account:tag}) => {
    if (!/^[a-f0-9]{32}$/.test(tag)) throw Error('未取得有效微信身份。');
    const changed = account && account !== tag;
    account = tag; verified = true;
    if (changed) wx.reLaunch({url:'/pages/analysis/index'});
    return tag;
  }).finally(() => { connecting = null; });
  return connecting;
}
const prefix = tag => `poker:pending:${tag}:`;
async function retrySaves() {
  const tag = await session();
  if (flushes.has(tag)) return flushes.get(tag);
  const work = (async () => {
    for (const key of wx.getStorageInfoSync().keys.filter(k => k.startsWith(prefix(tag)))) {
      if (account !== tag) throw Error('微信账号已变更。');
      const hand = wx.getStorageSync(key);
      if (!hand) continue;
      await invoke('save',{hand},tag); wx.removeStorageSync(key);
    }
  })().finally(() => flushes.delete(tag));
  flushes.set(tag,work); return work;
}
async function api(route,input = {}) {
  const previous = account, tag = await session();
  if (previous && tag !== previous) throw Error('微信账号已变更。');
  if (route !== 'save') {
    const data = await invoke(route,input,tag);
    if (account !== tag) throw Error('微信账号已变更。');
    return data;
  }
  const {hand} = input, key = prefix(tag) + hand.handId;
  let result;
  try { result = await invoke(route,input,tag); }
  catch (err) {
    if (account !== tag || (err.status && err.status < 500)) throw err;
    try { wx.setStorageSync(key,hand); } catch { throw Error('云端未保存，本机也没有足够空间缓存本手。'); }
    throw Error('尚未保存到云端，已加入本账号的本机重试队列。');
  }
  wx.removeStorageSync(key);
  if (account !== tag) throw Error('微信账号已变更。');
  return result;
}
module.exports = {api,session,retrySaves,ready};
