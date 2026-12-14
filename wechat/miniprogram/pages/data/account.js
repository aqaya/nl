const service = require('../../lib/service');
const {rewarded,empty:adBlank} = require('../../lib/rewarded');
const blank = {account:'',nickname:'',wallet:null,registeredAt:'',lastLoginAt:'',loginCount:0};
const when = value => value ? String(value).replace('T',' ').slice(0,19) : '—';
Page({
  data:{...blank,...adBlank,hasSession:false,busy:false,message:''},
  onLoad() {
    this.version = 0;
    this.ads = rewarded(service,typeof wx === 'undefined' ? null : wx,patch => this.setData(patch),tag => this.refreshWallet(tag));
  },
  onShow() { this.ads.show(); return this.refresh(); },
  onHide() { ++this.version; this.ads.hide(); },
  onUnload() { ++this.version; this.ads.dispose(); },
  watchAd() { return this.ads.watch(); },
  confirmAd() { return this.ads.confirm(); },
  async run(task, loadAds = false) {
    const version = ++this.version;
    this.setData({busy:true,message:''});
    try {
      const patch = await task();
      if (version === this.version) {
        this.setData(patch);
        if (loadAds && patch.account === service.currentTag()) {
          this.ads.owner(patch.account);
          this.ads.status(); // Independent: ad availability never blocks account actions.
        }
      }
    } catch (e) {
      if (version === this.version) this.setData({...(!service.currentTag() && blank),message:e.message});
    } finally {
      if (version === this.version) {
        this.setData({busy:false,hasSession:service.hasSession()});
        const tag = this.walletDue;
        this.walletDue = '';
        if (tag && tag === service.currentTag()) await this.refreshWallet(tag);
      }
    }
  },
  refresh() {
    const hasSession = service.hasSession();
    this.setData({...blank,hasSession,message:'',busy:false});
    const tag = service.currentTag();
    this.ads.owner(tag);
    if (!hasSession) { ++this.version; return; }
    if (tag) this.ads.status();
    return this.readAccount(tag);
  },
  refreshWallet(tag) {
    // Let an in-flight check-in or account read finish before fetching the new balance.
    if (this.data.busy) { this.walletDue = tag; return; }
    return this.run(async () => ({wallet:(await service.api('account',{},tag)).wallet}));
  },
  readAccount(tag) {
    return this.run(async () => {
      const {account,profile,wallet} = await service.api('account',{},tag || undefined);
      return {account,nickname:profile.nickname || '',registeredAt:when(profile.registeredAt),
        lastLoginAt:when(profile.lastLoginAt),loginCount:profile.loginCount || 0,wallet};
    }, !tag);
  },
  editName(e) { this.setData({nickname:e.detail.value}); },
  login() {
    if (this.data.busy || this.data.hasSession) return;
    return this.run(async () => {
      const nickname = this.data.nickname.trim();
      const result = await service.login(nickname ? {nickname} : {});
      getApp().retryPending();
      return {account:result.account,nickname:result.profile.nickname || '',wallet:result.wallet,message:'已登录。'};
    }, true);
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
    this.ads.owner('');
    return this.run(async () => { await service.logout(); return {...blank,message:'已退出登录。'}; });
  }
});
