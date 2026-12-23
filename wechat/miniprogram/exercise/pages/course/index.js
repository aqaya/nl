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
  reset(error = '') {
    this.game?.pause(); this.tag = ''; this.generation = (this.generation || 0)+1;
    this.setData({...blank,error,guest:!service.hasSession()});
    if (!this.data.course) return;
    let userMessage = '';
    this.game = lesson(this.data.course.stage,uuid,async (verb,body) => {
      userMessage = '';
      const generation = this.generation;
      let tag;
      try {
        tag = await service.session();
        if (generation !== this.generation || !this.visible) throw Error('页面已关闭。');
        if (!tag || tag !== service.currentTag() || (this.tag && tag !== this.tag)) { this.reset('账号已切换，请重新抽题。'); throw Error('账号已切换。'); }
        this.tag = tag;
        return await service.api('exercise-'+verb,body,tag);
      } catch (e) { if (generation === this.generation) userMessage = e.userMessage || ''; throw e; }
      finally { if (tag && generation === this.generation && tag !== service.currentTag()) this.reset('账号已切换，请重新抽题。'); }
    },state => this.setData({...state,guest:!service.hasSession(),error:state.error
      ? userMessage || (state.retry ? '练习进度尚未确认，请稍后重试。' : '此题暂不可用，请重新抽题。') : ''}));
  },
  onShow() {
    this.visible = true;
    const guest = !service.hasSession();
    if ((this.tag && this.tag !== service.currentTag()) || (this.data.guest && !guest)) this.reset();
    else this.setData({guest});
    if (!guest && !this.data.hand && !this.data.error && !this.data.busy) return this.game?.start();
  },
  onHide() { this.visible = false; ++this.generation; this.game?.pause(); },
  onUnload() { this.onHide(); },
  start() { return this.game?.start(); },
  answer(e) { return this.game?.answer(Number(e.currentTarget.dataset.index)); },
  retry() { return this.game?.retry(); },
  login() { wx.navigateTo({url:'/pages/data/account'}); },
  switchStage() { wx.switchTab({url:'/pages/exercise/index'}); }
});
