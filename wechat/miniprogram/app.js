const {cloudEnv} = require('./env');
const service = require('./lib/service');
App({
  onLaunch() {
    if (service.ready()) wx.cloud.init({env:cloudEnv,traceUser:false});
    wx.onNetworkStatusChange(({isConnected}) => { if (isConnected) this.retryPending(); });
  },
  onShow() { this.retryPending(); },
  async retryPending() {
    if (!service.ready()) return;
    try {
      const tag = await service.session(true);
      await service.retrySaves(tag);
      if (service.currentTag() === tag) await require('./lib/live').flush(tag);
    } catch (_) { /* Login is explicit. Pending owner-scoped work remains on disk. */ }
  }
});
