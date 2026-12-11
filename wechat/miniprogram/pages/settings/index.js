const {api,ready,retrySaves} = require('../../lib/service');
Page({
  data:{ready:false,choices:[],labels:['本地离线策略'],index:0,busy:false,message:'',loaded:false},
  async onShow() {
    this.setData({ready:ready(),loaded:false});
    if (!ready()) return;
    try {
      const {options,settings} = await api('ai-config');
      const choices = [null,...options];
      const index = settings.enabled ? Math.max(0,choices.findIndex(o => o && o.provider === settings.provider && o.model === settings.model)) : 0;
      this.setData({choices,labels:choices.map(o => o ? `${o.provider} · ${o.model}` : '本地离线策略'),index,loaded:true,message:options.length?'':'运营者尚未配置模型。'});
    } catch(e) { this.setData({message:e.message}); }
  },
  select(e) {this.setData({index:Number(e.detail.value)});},
  async save() {
    if (this.data.busy) return;
    const o = this.data.choices[this.data.index];
    this.setData({busy:true});
    try { await api('ai-settings',o ? {enabled:true,provider:o.provider,model:o.model} : {enabled:false}); this.setData({message:'已保存至当前微信账号。'}); }
    catch(e){this.setData({message:e.message});} finally{this.setData({busy:false});}
  },
  async retry() {
    if (this.data.busy) return;
    this.setData({busy:true});
    try { await retrySaves(); this.setData({message:'本机待同步牌局已完成重试。'}); }
    catch(e){this.setData({message:e.message});} finally{this.setData({busy:false});}
  }
});
