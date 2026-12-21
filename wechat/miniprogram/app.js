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
    const guestNotice = () => wx.showToast({title:'未登录，部分功能不可使用',icon:'none',duration:2500});
    if (!service.ready()) {
      wx.showToast({title:'云服务未配置，仅可使用本地功能',icon:'none',duration:2500});
      return;
    }
    wx.showModal({
      title:'登录微信账号',
      content:'云端对战、战绩同步、模型出题和点评需要登录。暂不登录也可以使用范围分析和本地训练工具。',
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
