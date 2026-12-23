const service = require('../../lib/service');
const live = require('../../lib/live');
Page({
  data:{ready:false,busy:false,message:'',legacyNotice:''},
  async onShow() {
    const visit = this.visit = (this.visit || 0) + 1;
    this.tag = '';
    this.setData({ready:false,busy:false,legacyNotice:'',message:''});
    if (!service.ready()) { this.setData({message:'牌局记录暂不可用，请稍后再试。'}); return; }
    try {
      const tag = await service.session(true);
      if (this.visit !== visit) return;
      this.tag = tag;
      this.setData({ready:true,legacyNotice:live.legacyNotice(tag)});
    } catch(e) { if (this.visit === visit) this.setData({message:e.userMessage || '暂时无法读取牌局记录，请稍后再试。'}); }
  },
  onHide() { ++this.visit; },
  async retry() {
    if (!this.data.ready || this.data.busy) return;
    const visit = this.visit;
    this.setData({busy:true});
    try {
      await live.open(this.tag);
      if (this.visit === visit) this.setData({message:'已检查当前牌桌，可前往历史牌局查看记录。'});
    } catch(e) { if (this.visit === visit) this.setData({message:e.userMessage || '暂时无法读取牌局记录，请稍后再试。'}); }
    finally { if (this.visit === visit) this.setData({busy:false}); }
  }
});
