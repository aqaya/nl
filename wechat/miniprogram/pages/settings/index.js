const service = require('../../lib/service');
const live = require('../../lib/live');
Page({
  data:{ready:false,choices:[],labels:['默认策略'],index:0,busy:false,message:'',loaded:false,legacyNotice:''},
  async onShow() {
    const visit = this.visit = (this.visit || 0) + 1;
    this.tag = '';
    this.setData({ready:service.ready(),loaded:false,busy:false,choices:[],index:0,legacyNotice:'',message:''});
    if (!service.ready()) return;
    try {
      const tag = await service.session(true);
      if (this.visit !== visit) return;
      this.tag = tag;
      this.setData({legacyNotice:live.legacyNotice(tag)});
      const {options,settings} = await service.api('ai-config',{},tag);
      if (this.visit !== visit) return;
      const choices = [null,...options];
      const index = settings.enabled ? Math.max(0,choices.findIndex(o => o && o.provider === settings.provider && o.model === settings.model)) : 0;
      this.setData({choices,labels:choices.map(o => o ? `${o.provider} · ${o.model}` : '默认策略'),index,loaded:true,message:options.length?'':'运营者尚未配置模型。'});
    } catch(e) { if (this.visit === visit) this.setData({message:e.message}); }
  },
  onHide() { ++this.visit; },
  select(e) {this.setData({index:Number(e.detail.value)});},
  async save() {
    if (this.data.busy || !this.data.loaded) return;
    const o = this.data.choices[this.data.index];
    this.setData({busy:true});
    try { await service.api('ai-settings',o ? {enabled:true,provider:o.provider,model:o.model} : {enabled:false},this.tag); this.setData({message:'已保存至当前微信账号。'}); }
    catch(e){this.setData({message:e.message});} finally{this.setData({busy:false});}
  },
  async retry() {
    if (this.data.busy) return;
    this.setData({busy:true});
    try {
      await live.open(this.tag || await service.session(true));
      this.setData({message:'已请求云端检查当前牌桌的结算归档，可前往历史牌局查看。'});
    } catch(e){this.setData({message:e.message});} finally{this.setData({busy:false});}
  }
});
