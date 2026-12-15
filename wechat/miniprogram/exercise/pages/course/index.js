const {courses,lesson} = require('../../../lib/course-ui');
const service = require('../../../lib/service');
const {uuid} = require('../../../lib/table');
const blank = {hand:null,busy:'',retry:'',error:''};
Page({
  data:{...blank,course:null,guest:false},
  onLoad(query) {
    this.setData({course:courses.find(c => c.stage === Number(query.stage)) || null});
    this.reset();
  },
  reset() {
    this.game?.pause(); this.tag = ''; this.generation = (this.generation || 0)+1;
    this.setData({...blank,guest:!service.hasSession()});
    if (!this.data.course) return;
    this.game = lesson(this.data.course.stage,uuid,async (verb,body) => {
      const generation = this.generation, tag = await service.session();
      if (generation !== this.generation || !this.visible) throw Error('页面已关闭。');
      if (!tag || tag !== service.currentTag() || (this.tag && tag !== this.tag)) { this.reset(); throw Error('账号已切换。'); }
      this.tag = tag;
      try { return await service.api('exercise-'+verb,body,tag); }
      finally { if (generation === this.generation && tag !== service.currentTag()) this.reset(); }
    },state => this.setData(state));
  },
  onShow() { this.visible = true; if (this.tag && this.tag !== service.currentTag()) this.reset(); else this.setData({guest:!service.hasSession()}); },
  onHide() { this.visible = false; ++this.generation; this.game?.pause(); },
  onUnload() { this.onHide(); },
  start() { return this.game?.start(); },
  answer(e) { return this.game?.answer(Number(e.currentTarget.dataset.index)); },
  next() { return this.game?.next(); }, retry() { return this.game?.retry(); },
  login() { wx.navigateTo({url:'/pages/data/account'}); },
  switchStage() { wx.switchTab({url:'/pages/exercise/index'}); }
});
