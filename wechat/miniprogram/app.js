const {cloudEnv} = require('./env');
const service = require('./lib/service');
const live = require('./lib/live');
const notified = new Set();
function notifyLegacy(tag) {
  if (notified.has(tag)) return;
  const content = live.legacyNotice(tag);
  if (content) {
    wx.showModal({title:'旧版牌局已保留在本机',content,showCancel:false});
    notified.add(tag);
  }
}
App({
  onLaunch() {
    if (service.ready()) wx.cloud.init({env:cloudEnv,traceUser:false});
    wx.onNetworkStatusChange(({isConnected}) => { if (isConnected) this.retryPending(); });
  },
  onShow() { return this.retryPending(); },
  async retryPending() {
    if (!service.ready() || !service.hasSession()) return;
    try {
      const tag = await service.session(true);
      try {
        await live.open(tag); // table-get also repairs any outstanding server-side archive.
      } finally { notifyLegacy(tag); }
    } catch (_) { /* Never log in or replay client data. Settings offers an explicit retry. */ }
  }
});
