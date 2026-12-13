const service = require('../../lib/service');
const blank = {account:'',nickname:'',wallet:null,registeredAt:'',lastLoginAt:'',loginCount:0};
const when = value => value ? String(value).replace('T',' ').slice(0,19) : '—';
Page({
  data:{...blank,hasSession:false,busy:false,message:''},
  onLoad() { this.version = 0; },
  onShow() { return this.refresh(); },
  onHide() { ++this.version; },
  onUnload() { ++this.version; },
  async run(task) {
    const version = ++this.version;
    this.setData({busy:true,message:''});
    try {
      const patch = await task();
      if (version === this.version) this.setData(patch);
    } catch (e) {
      if (version === this.version) this.setData({...(!service.currentTag() && blank),message:e.message});
    } finally {
      if (version === this.version) this.setData({busy:false,hasSession:service.hasSession()});
    }
  },
  refresh() {
    const hasSession = service.hasSession();
    this.setData({...blank,hasSession,message:'',busy:false});
    if (!hasSession) { ++this.version; return; }
    return this.run(async () => {
      const {account,profile,wallet} = await service.api('account');
      return {account,nickname:profile.nickname || '',registeredAt:when(profile.registeredAt),
        lastLoginAt:when(profile.lastLoginAt),loginCount:profile.loginCount || 0,wallet};
    });
  },
  editName(e) { this.setData({nickname:e.detail.value}); },
  login() {
    if (this.data.busy || this.data.hasSession) return;
    return this.run(async () => {
      const nickname = this.data.nickname.trim();
      const result = await service.login(nickname ? {nickname} : {});
      getApp().retryPending();
      return {account:result.account,nickname:result.profile.nickname || '',wallet:result.wallet,message:'已登录。'};
    });
  },
  saveName() {
    if (this.data.busy || !this.data.account) return;
    return this.run(async () => {
      const {profile} = await service.api('profile-set',{nickname:this.data.nickname.trim()},this.data.account);
      return {nickname:profile.nickname || '',message:'昵称已保存。'};
    });
  },
  checkin() {
    if (this.data.busy || !this.data.account) return;
    return this.run(async () => {
      const {balance,streak,already,granted,day} = await service.api('checkin',{},this.data.account);
      return {wallet:{balance,streak,checkedIn:true,day},message:already ? '今天已签到，不会重复发放。' : `签到成功，获得 ${granted} 训练币。`};
    });
  },
  logout() {
    if (this.data.busy) return;
    return this.run(async () => { await service.logout(); return {...blank,message:'已退出登录。'}; });
  }
});
