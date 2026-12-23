const service = require('../../../lib/service');
const {uuid} = require('../../../lib/table');
const {positions,defaults,options,table,decision} = require('../../view');
const key = tag => `poker:exercise:v1:${tag}`;
const setup = config => ({config,groups:options(config),table:table(config,null)});
const initial = () => ({...setup({...defaults}),hand:null,active:false,more:false,history:false,amount:'',busy:'',error:'',retryKind:'',guest:false});
function message(e) {
  if (e.userMessage) return e.userMessage;
  if (e.status === 429) return '练习额度暂不可用，请稍后再试。';
  if (e.status === 504 || /timeout|timed out/i.test(e.message)) return '等待超时，请稍后重试这一步。';
  if (e.status === 409) return '局面已变化，请重新读取进度。';
  return '暂时无法继续练习，请稍后重试。';
}
Page({
  data:initial(),
  onLoad() { this.epoch = 0; },
  onShow() { this.visible = true; return this.connect(); },
  onHide() {
    this.visible = false; ++this.epoch; this.tag = ''; this.record = this.state = null;
    this.setData(initial());
  },
  onUnload() { this.onHide(); },
  async connect() {
    const epoch = ++this.epoch;
    this.tag = ''; this.state = this.record = null;
    this.setData({...initial(),busy:'正在读取练习…'});
    try {
      if (!service.hasSession()) { this.setData({busy:'',guest:true}); return; }
      const tag = await service.session(true);
      if (epoch !== this.epoch || !this.visible) return;
      if (!tag || tag !== service.currentTag()) throw Error('账号已变更，请重新连接。');
      this.tag = tag;
      this.record = wx.getStorageSync(key(tag)) || null;
      this.setData({busy:''});
      if (this.record) {
        this.setData({...setup(this.record.config),active:true});
        await this.send('get',{id:this.record.id}); // Read only: never restart an AI step on entry.
      }
    } catch (e) { if (epoch === this.epoch) this.setData({busy:'',error:message(e),retryKind:'connect'}); }
  },
  owner() {
    if (this.visible && this.tag && this.tag === service.currentTag()) return true;
    if (this.visible) {
      ++this.epoch; this.tag = ''; this.state = this.record = null;
      this.setData({...initial(),error:'请重新核验微信账号。',retryKind:'connect'});
    }
    return false;
  },
  choose(e) {
    if (this.data.active || this.data.busy || this.data.hand) return;
    const {key,value} = e.currentTarget.dataset, c = {...this.data.config};
    if (key === 'seats') {
      if (![6,9].includes(+value)) return;
      if ([c.hero,c.villain].some(p => p !== 'random' && !positions[value].includes(p))) {
        this.setData({error:'所选位置不在这张桌上，请先调整自己或对手的位置。'}); return;
      }
      c.seats = +value;
    } else {
      const item = this.data.groups.find(g => g.key === key)?.items.find(o => String(o.value) === String(value));
      if (!item || item.disabled) return;
      c[key] = item.value;
    }
    this.setData({...setup(c),error:this.data.retryKind ? this.data.error : ''});
  },
  more() { this.setData({more:!this.data.more}); },
  history() { this.setData({history:!this.data.history}); },
  amount(e) { this.setData({amount:e.detail.value}); },
  login() { wx.navigateTo({url:'/pages/data/account'}); },
  // Persist the exact intent BEFORE crossing the network. Never persist private cards or credentials.
  save(record) {
    if (record) wx.setStorageSync(key(this.tag),record); else wx.removeStorageSync(key(this.tag));
    this.record = record;
  },
  issue(verb,body) {
    const pending = {verb,body:{...body,requestId:uuid()}};
    try { this.save({...this.record,id:body.id,config:this.data.config,pending}); }
    catch { this.setData({error:'无法保存练习进度，请检查设备存储空间后重试。'}); return; }
    this.setData({active:true,more:false});
    return this.send(verb,pending.body);
  },
  start() {
    if (this.data.busy || this.record || this.data.retryKind || !this.owner()) return;
    this.state = null; this.setData({hand:null,history:false});
    return this.issue('start',{id:uuid(),config:this.data.config});
  },
  act(e) {
    const h = this.state, action = e.currentTarget.dataset.action;
    if (this.data.busy || this.data.retryKind || h?.phase !== 'hero' || !h.legal.actions.includes(action) || !this.owner()) return;
    const {min,max,call} = h.legal;
    const amount = ['bet','raise'].includes(action) ? Number(this.data.amount) : action === 'call' ? call : action === 'allin' ? max : 0;
    if (['bet','raise'].includes(action) && (!String(this.data.amount).trim() || !Number.isSafeInteger(amount * 10) || amount < min || amount > max)) {
      this.setData({error:`下注总额须在 ${min}–${max} BB 之间，最小单位 0.1 BB。`}); return;
    }
    return this.issue('act',{id:h.id,version:h.version,action,amount});
  },
  next() {
    const h = this.state;
    if (this.data.busy || this.data.retryKind || !['opponent','review'].includes(h?.phase) || !this.owner()) return;
    return this.issue('next',{id:h.id,version:h.version});
  },
  async send(verb,body) {
    if (!this.owner()) return;
    const epoch = this.epoch, tag = this.tag;
    const current = () => epoch === this.epoch && this.owner();
    const waiting = {get:'正在恢复进度…',start:'正在出题…',act:'正在提交决定…',next:this.state?.phase === 'review' ? '正在复盘…' : '对手正在行动…'};
    this.setData({busy:waiting[verb],error:'',retryKind:''});
    try {
      const h = await service.api('exercise-'+verb,body,tag);
      if (!current()) return;
      const baseline = this.record.version;
      if (!h || h.id !== body.id || h.version == null || !['hero','opponent','review','done'].includes(h.phase) ||
          (typeof baseline === 'number' && h.version < baseline) || (body.version != null && body.version === h.version)) {
        throw Object.assign(Error('收到过期或不匹配的局面，请重新读取。'),{status:409});
      }
      const hand = decision(h), seats = table(this.data.config,h);
      const intent = this.record.pending;
      // A newer version means the old command is no longer actionable, even on another device.
      const pending = verb === 'get' && intent && intent.verb !== 'start' && intent.body.version === h.version ? intent : null;
      this.save(h.phase === 'done' ? null : {...this.record,version:h.version,pending}); this.state = h;
      this.setData({hand,table:seats,active:h.phase !== 'done',amount:String(hand.min),busy:'',
        retryKind:pending ? 'pending' : '',error:pending ? '上一步尚未确认，请稍后重试这一步。' : ''});
    } catch (e) {
      if (!current()) return;
      const p = this.record.pending;
      const notStarted = verb === 'get' && e.status === 404 && p?.verb === 'start';
      let retryKind = verb === 'get' || e.status === 409 ? 'get' : 'pending';
      if (notStarted || (p && e.retry === 'same')) retryKind = 'pending';
      else if (p && e.retry === 'new') retryKind = 'new'; // Definitive rejection, never a transport timeout.
      else if (e.retry === 'restart' || e.retry === 'change') {
        retryKind = 'abandon';
        if (e.retry === 'change' && p?.verb === 'act' && this.state?.phase === 'hero') retryKind = '';
      }
      this.setData({busy:'',error:notStarted ? '上次出题尚未确认，请稍后重试。' : message(e),retryKind});
    }
  },
  retry() {
    if (this.data.busy) return;
    const kind = this.data.retryKind;
    if (kind === 'connect') return this.connect();
    if (!this.record || !this.owner()) return;
    if (kind === 'get') return this.send('get',{id:this.record.id});
    const p = this.record.pending;
    if (kind === 'new' && p) return this.issue(p.verb,p.body);
    if (kind === 'pending' && p) return this.send(p.verb,p.body);
  },
  settings() {
    if (this.data.hand?.phase !== 'done') return;
    this.state = null; this.setData({...initial(),...setup(this.data.config)});
  },
  abandon() {
    if (!this.record || !this.owner()) return;
    const epoch = this.epoch, id = this.record.id;
    wx.showModal({title:'放弃本题？',content:'放弃后将无法继续这道题。',confirmText:'放弃本题',
      success:({confirm}) => {
        if (!confirm || epoch !== this.epoch || this.record?.id !== id || !this.owner()) return;
        try { this.save(null); } catch { this.setData({error:'无法清除进度，请重试。'}); return; }
        ++this.epoch; this.state = null; this.setData({...initial(),...setup(this.data.config)});
      }});
  }
});
