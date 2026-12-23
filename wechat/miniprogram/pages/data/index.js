const service = require('../../lib/service');
const {zone,last30} = require('./period');

const blank = {phase:'guest',nickname:'',hands:null,net:''};
Page({
  data:{...blank},
  onLoad() { this.version = 0; },
  onShow() { return this.refresh(); },
  onHide() { ++this.version; this.setData(blank); },
  onUnload() { this.onHide(); },
  async refresh() {
    const version = ++this.version;
    if (!service.hasSession()) { this.setData(blank); return; }
    this.setData({...blank,phase:'loading'});
    try {
      const tag = await service.session();
      if (version !== this.version) return;
      const timeZone = zone(), {from,to} = last30(timeZone);
      const [{profile},stats] = await Promise.all([
        service.api('account',{},tag), service.api('stats',{period:'day',timeZone},tag)
      ]);
      if (version !== this.version) return;
      if (tag !== service.currentTag()) { this.setData(blank); return; }
      if (stats.period !== 'day' || stats.timeZone !== timeZone || !Array.isArray(stats.rows)) throw Error('统计格式无效');
      let hands = 0, net = 0;
      for (const row of stats.rows) {
        if (row.period < from || row.period > to) continue;
        if (!Number.isInteger(row.hands) || row.hands < 0 || !Number.isFinite(row.net)) throw Error('战绩格式无效');
        hands += row.hands; net += row.net;
      }
      net = Number(net.toFixed(2));
      this.setData({phase:'ready',nickname:profile.nickname || '',hands,net:(net > 0 ? '+' : '') + net});
    } catch {
      if (version === this.version) this.setData({...blank,phase:service.hasSession() ? 'error' : 'guest'});
    }
  }
});
