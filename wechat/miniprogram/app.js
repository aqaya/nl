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
  onShow({path} = {}) {
    if (!this.launchChecked) {
      this.launchChecked = true;
      if (!service.hasSession() && path !== 'pages/data/account') this.promptLogin();
    }
    return this.retryPending();
  },
  promptLogin() {
    const guestNotice = () => wx.showToast({title:'暂未登录，可继续离线练习',icon:'none',duration:2500});
    if (!service.ready()) {
      wx.showToast({title:'暂时无法登录，可先离线练习',icon:'none',duration:2500});
      return;
    }
    wx.showModal({
      title:'登录微信账号',
      content:'牌桌对战、保存战绩、在线出题和点评需要登录。暂不登录也可以使用范围分析和离线练习。',
      confirmText:'去登录',cancelText:'暂不登录',
      success:({confirm}) => {
        if (service.hasSession()) return;
        if (confirm) wx.navigateTo({url:'/pages/data/account'});
        else guestNotice();
      }
    });
  },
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
