const service = require('../../lib/service');
const live = require('../../lib/live');
Page({
  data:{ready:false,busy:false,message:'',legacyNotice:''},
  async onShow() {
    const visit = this.visit = (this.visit || 0) + 1;
    this.tag = '';
    this.setData({ready:false,busy:false,legacyNotice:'',message:''});
    if (!service.ready()) return;
    try {
      const tag = await service.session(true);
      if (this.visit !== visit) return;
      this.tag = tag;
      this.setData({ready:true,legacyNotice:live.legacyNotice(tag)});
    } catch(e) { if (this.visit === visit) this.setData({message:e.message}); }
  },
  onHide() { ++this.visit; },
  async retry() {
    if (!this.data.ready || this.data.busy) return;
    const visit = this.visit;
    this.setData({busy:true});
    try {
      await live.open(this.tag);
      if (this.visit === visit) this.setData({message:'已请求云端检查当前牌桌的结算归档，可前往历史牌局查看。'});
    } catch(e) { if (this.visit === visit) this.setData({message:e.message}); }
    finally { if (this.visit === visit) this.setData({busy:false}); }
  }
});
