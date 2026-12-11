const {cloudEnv} = require('./env');
const service = require('./lib/service');
App({
  onLaunch() {
    if (service.ready()) wx.cloud.init({env:cloudEnv,traceUser:false});
  },
  onShow() {
    if (service.ready()) service.session(true).then(() => service.retrySaves()).catch(() => {});
  }
});
