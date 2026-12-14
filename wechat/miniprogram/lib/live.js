const service = require('./service');

// Only an authenticated server view can resume a table. Never fall back to v1 storage.
async function open(tag) {
  if (!tag) throw Object.assign(Error('请先登录微信账号。'),{status:401});
  const view = await service.api('table-get',{activeOnly:true},tag);
  if (typeof view?.version !== 'string' || !(view.hand === null || (view.hand && typeof view.hand === 'object' && !Array.isArray(view.hand)))) {
    throw Object.assign(Error('云端牌桌响应无效，请重试。'),{status:502});
  }
  return view;
}

function legacyNotice(tag) {
  if (!tag || service.currentTag() !== tag) return '';
  const slot = wx.getStorageSync(`poker:live:v1:${tag}`);
  if (slot?.hand || slot?.dirty || wx.getStorageInfoSync().keys.some(k => k.startsWith(`poker:pending:${tag}:`))) {
    return '本机保留了此账号的旧版牌局数据，不会上传、续玩或计入云端战绩。已存入云端的历史牌局仍可查看。';
  }
  return '';
}
module.exports = {open,legacyNotice};
