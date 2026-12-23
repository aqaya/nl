const service = require('./service');

// Only an authenticated server view can resume a table. Never fall back to v1 storage.
async function open(tag) {
  if (!tag) throw Object.assign(Error('请先登录微信账号。'),{status:401});
  const view = await service.api('table-get',{activeOnly:true},tag);
  if (typeof view?.version !== 'string' || !(view.hand === null || (view.hand && typeof view.hand === 'object' && !Array.isArray(view.hand)))) {
    throw Object.assign(Error('暂时无法读取牌桌，请重试。'),{status:502});
  }
  return view;
}

function legacyNotice(tag) {
  if (!tag || service.currentTag() !== tag) return '';
  const slot = wx.getStorageSync(`poker:live:v1:${tag}`);
  if (slot?.hand || slot?.dirty || wx.getStorageInfoSync().keys.some(k => k.startsWith(`poker:pending:${tag}:`))) {
    return '旧版牌局保留在此设备，不会上传或计入账号战绩，也无法续玩。已保存的对战仍可在历史牌局中查看。';
  }
  return '';
}
module.exports = {open,legacyNotice};
