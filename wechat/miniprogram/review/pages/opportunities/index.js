const { api } = require('../../../lib/service');
const { pos,date,streets,names } = require('../../format');
Page({
  data:{rows:[],busy:false,more:false,status:''},
  onLoad(options) {
    this.version = 0;
    try {
      const {metric,label,hits,ops,timeZone,period,from,to} = JSON.parse(decodeURIComponent(options.q));
      this.query = {metric,timeZone,period,from,to}; this.expected = {hits,ops};
      this.setData({title:`${label} · ${hits}/${ops}`}); return this.reset();
    } catch (_) { this.setData({status:'无效的机会范围。请返回「我的数据」选择指标。'}); }
  },
  onUnload() { ++this.version; },
  reset() {
    if (!this.query) return;
    ++this.version; this.cursor = null; this.hits = 0;
    this.setData({rows:[],busy:false,more:!!this.expected.ops,status:'此范围内没有该指标的机会。'});
    if (this.expected.ops) return this.loadMore();
  },
  async loadMore() {
    if (this.data.busy || !this.data.more) return;
    const version = ++this.version;
    this.setData({busy:true,status:'正在读取机会…'});
    try {
      const {rows,nextCursor} = await api('opportunities',{...this.query,cursor:this.cursor});
      if (version!==this.version) return;
      const batch = rows.map(r=>({key:`${r.handId}/${r.step}`,handId:r.handId,step:r.step,
        text:`${r.hit?'命中':'未命中'} · ${date(r.endedAt)} · ${pos(r.heroPos)} · ${streets[r.street]} · ${names[r.action]}`}));
      this.cursor = nextCursor; this.hits += rows.filter(r=>r.hit).length;
      const all = this.data.rows.concat(batch), n=all.length;
      let status = `已列出 ${n} 次机会：命中 ${this.hits}，未命中 ${n-this.hits}。`;
      if (!batch.length && nextCursor) status += '本批没有匹配机会，可继续加载。';
      if (!nextCursor && (n!==this.expected.ops || this.hits!==this.expected.hits)) status += '与面板统计不一致，请返回刷新数据。';
      this.setData({rows:all,more:!!nextCursor,busy:false,status});
    } catch (e) { if (version===this.version) this.setData({busy:false,more:true,status:e.userMessage || '未能读取记录，请重试。'}); }
  },
  replay(e) { const row=this.data.rows[e.currentTarget.dataset.index]; if (row) wx.navigateTo({url:`/review/pages/replay/index?handId=${encodeURIComponent(row.handId)}&step=${row.step}`}); }
});
