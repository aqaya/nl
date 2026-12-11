const { api } = require('../../lib/service');
const periods = ['day', 'week', 'month', 'year'];
const windows = ['近 30 天（含今天）', '最近一个有记录的周期', '全部有记录的周期'];
const metrics = [ ['vpip','VPIP · 自愿入池'], ['pfr','PFR · 翻前加注'], ['threeBet','3-Bet · 翻前再加注'],
  ['foldToThreeBet','Fold to 3-Bet'], ['cBet','C-Bet · 持续下注'], ['foldToCBet','Fold to C-Bet'],
  ['steal','Steal · 偷盲'], ['checkRaise','Check/Raise · 过牌加注'], ['wtsd','WTSD · 摊牌率'], ['wsd','WSD · 摊牌胜率'] ];
const rounded = n => Number(n.toFixed(2));
const signed = n => (n > 0 ? '+' : '') + rounded(n);
const valid = r => r && Number.isInteger(r.hits) && Number.isInteger(r.opportunities) && r.hits >= 0 && r.hits <= r.opportunities;
const pct = (h, n) => n ? `${rounded(100 * h / n)}%` : '—';
const rate = r => valid(r) ? `${pct(r.hits,r.opportunities)} (${r.hits}/${r.opportunities})` : '未记录';
function zone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (_) { return 'UTC'; } }
function last30(timeZone) {
  // UTC is the fallback for runtimes without Intl. Otherwise use device civil dates, not elapsed 24h intervals.
  const today = new Date(), start = new Date(today);
  const day = d => timeZone === 'UTC' ? d.toISOString().slice(0,10) : [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
  if (timeZone === 'UTC') start.setUTCDate(start.getUTCDate()-29); else start.setDate(start.getDate()-29);
  return { period:'day', from:day(start), to:day(today) };
}
async function groups(period, timeZone) {
  const result = await api('stats', {period,timeZone});
  if (result.period !== period || result.timeZone !== timeZone || !Array.isArray(result.rows)) throw Error('统计格式无效');
  return result.rows.slice().sort((a,b) => b.period.localeCompare(a.period));
}
Page({
  data:{ periods:['日','周','月','年'], periodIndex:0, windows, windowIndex:0, timeZone:zone(), rows:[], metrics:[], trend:null, loading:false },
  onLoad() { this.version = this.hudVersion = 0; this.windowKey = 'last30'; },
  onShow() { return this.load(); },
  onHide() { ++this.version; ++this.hudVersion; },
  onUnload() { this.onHide(); },
  changePeriod(e) { this.setData({periodIndex:Number(e.detail.value)}); return this.load(); },
  changeWindow(e) { const i = Number(e.detail.value); this.windowKey = this.keys[i]; this.setData({windowIndex:i}); return this.showWindow(); },
  async load() {
    const version = ++this.version; ++this.hudVersion;
    const period = periods[this.data.periodIndex], { timeZone } = this.data;
    this.daily = this.filter = null; this.groups = [];
    this.setData({ loading:true, rows:[], metrics:[], trend:null, coverage:'', status:'正在读取统计…' });
    try {
      const rows = await groups(period,timeZone);
      if (version !== this.version) return;
      this.groups = rows; this.keys = ['last30','latest','all', ...rows.map(r=>r.period)];
      if (!this.keys.includes(this.windowKey)) this.windowKey = 'latest';
      this.setData({ rows:rows.map(r=>({ period:r.period, hands:r.hands, net:signed(r.net), bb100:signed(r.bb100), profit:rate(r.profitRate), vpip:rate(r.vpip), pfr:rate(r.pfr), threeBet:rate(r.threeBet) })),
        windows:[...windows,...rows.map(r=>r.period)], windowIndex:this.keys.indexOf(this.windowKey), loading:false,
        status:rows.length ? `共 ${rows.length} 个周期` : '暂无已结算并保存的牌局。' });
      if (rows.length) await this.showWindow();
    } catch (e) { if (version === this.version) this.setData({ loading:false, status:`未能读取统计，请刷新重试。${e.message || ''}` }); }
  },
  async showWindow() {
    const version = ++this.hudVersion, key = this.windowKey, period = periods[this.data.periodIndex];
    let rows = this.groups, filter;
    this.filter = null; this.setData({metrics:[],trend:null,coverage:'正在计算区间…'});
    if (key === 'last30') {
      filter = last30(this.data.timeZone);
      if (period !== 'day') {
        try { this.daily = this.daily || groups('day',this.data.timeZone); rows = await this.daily; }
        catch (_) { if (version === this.hudVersion) { this.daily = null; this.setData({coverage:'未能读取逐日数据，请刷新重试。'}); } return; }
        if (version !== this.hudVersion) return;
      }
      rows = rows.filter(r=>r.period >= filter.from && r.period <= filter.to);
    } else {
      if (key !== 'all') rows = key === 'latest' ? rows.slice(0,1) : rows.filter(r=>r.period===key);
      const bucket = key === 'all' ? null : key === 'latest' ? rows[0]?.period : key;
      filter = {period,from:bucket,to:bucket};
    }
    if (!rows.length) { this.setData({coverage:`${filter.from || ''} 至 ${filter.to || ''} · 暂无已保存牌局`}); return; }
    this.filter = filter;
    const counts = metrics.map(([key,label])=>{
      let hits = 0, ops = 0; const known = rows.every(r => valid(r[key]));
      if (known) for (const r of rows) { hits += r[key].hits; ops += r[key].opportunities; }
      return {key,label,hits,ops,known,bar:key==='wtsd' || key==='wsd',width:known && ops ? pct(hits,ops) : '0%',value:known ? `${pct(hits,ops)} (${hits}/${ops})` : '未记录'};
    });
    let net = 0; const points = rows.slice().reverse().map(r=>net += r.net);
    const first = rows[rows.length-1].period, last = rows[0].period;
    this.setData({ metrics:counts, coverage:`${filter.from || first} 至 ${filter.to || last} · ${rows.reduce((s,r)=>s+r.hands,0)} 手已结算`,
      trend:`${first} → ${last} · ${points.length} 个记录点 · 累计 ${signed(net)} BB` }, ()=>this.drawTrend(version,points));
  },
  drawTrend(version, points) {
    if (version !== this.hudVersion) return;
    this.createSelectorQuery().select('#trend').boundingClientRect(rect=>{
      if (!rect || version !== this.hudVersion) return;
      const ctx = wx.createCanvasContext('trend',this), w=rect.width, h=rect.height;
      const lo = points.reduce((a,b)=>Math.min(a,b),0), hi = points.reduce((a,b)=>Math.max(a,b),0);
      const x = i => points.length===1 ? w/2 : 5+(w-10)*i/(points.length-1), y = n => hi===lo ? h/2 : 5+(h-10)*(hi-n)/(hi-lo);
      ctx.setStrokeStyle('#bac9c0'); ctx.beginPath(); ctx.moveTo(0,y(0)); ctx.lineTo(w,y(0)); ctx.stroke();
      ctx.setStrokeStyle('#177351'); ctx.setLineWidth(2); ctx.beginPath(); points.forEach((n,i)=>i ? ctx.lineTo(x(i),y(n)) : ctx.moveTo(x(i),y(n))); ctx.stroke();
      ctx.setFillStyle('#177351'); ctx.beginPath(); ctx.arc(x(points.length-1),y(points[points.length-1]),3,0,2*Math.PI); ctx.fill(); ctx.draw();
    }).exec();
  },
  opportunity(e) {
    const m = this.data.metrics[e.currentTarget.dataset.index]; if (!this.filter || !m?.known) return;
    const q = {metric:m.key,hits:m.hits,ops:m.ops,label:m.label,timeZone:this.data.timeZone,...this.filter};
    wx.navigateTo({url:'/review/pages/opportunities/index?q='+encodeURIComponent(JSON.stringify(q))});
  }
});
