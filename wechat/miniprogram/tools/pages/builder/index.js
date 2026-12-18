const {createWorkbench} = require('../../range-builder-workbench');
const service = require('../../../lib/service');
const {exactChoices, randomExactGroup} = require('../../reference');
const {cardFace} = require('../../../lib/suit-text');

const streets = ['preflop','flop','turn','river'];
const names = {preflop:'翻前', flop:'翻牌', turn:'转牌', river:'河牌', rfi:'RFI 首开', limp:'Limp 底池', srp:'单加注底池', utg1:'UTG+1',
  fold:'弃牌', call:'跟注', raise:'加注', bet:'下注', check:'过牌', allin:'全下', sb:'SB', bb:'BB', post:'下盲注'};
const name = id => names[id] || String(id).toUpperCase();
const number = n => +Number(n).toFixed(3);
const dataset = e => e.currentTarget.dataset;
const fields = {seats:'桌型', depth:'初始后手', street:'决策街', hero:'英雄位置', kind:'节点 / 底池'};
const closed = {draftBoard:null, active:-1, suits:[], draftFaces:[]};
const editor = {expr:'*', mix:[], dirty:false, freshPick:true, selected:[], mixed:false, selectedInfo:''};
const cards = board => board.map(cardFace);
function configFields(w) {
  const options = {seats:[6,9], depth:[100,150,200,300], street:streets, hero:w.positions(), kind:w.kinds()};
  return Object.keys(fields).map(key => {
    const ids = options[key];
    const labels = ids.map(id => key === 'seats' ? id+' 人桌' : key === 'depth' ? id+' BB' : name(id));
    const index = ids.indexOf(w.config[key]);
    return {key,title:fields[key],ids,labels,index,value:labels[index]};
  });
}
function lines(scene) {
  return streets.slice(0, streets.indexOf(scene.config.street)+1).map(street => ({street:name(street), turns:scene.line.filter(l => l.street === street).map(l =>
    `${name(l.pos)} · ${name(l.action)}${l.to > 0 && !['fold','check'].includes(l.action) ? ' 至 '+number(l.to)+' BB' : ''} · 池 ${number(l.pot)} BB`)}));
}
function rangeView(w, stage, selected) {
  const chosen = new Set(stage === 'node' ? selected : []);
  return w.rows.map(row => {
    const key = row.key;
    const weight = stage === 'entry' ? row.entry : row.weight;
    return {key, value:number(weight), available:weight > 0, chosen:chosen.has(key), assigned:stage === 'node' && !!w.allocation[key]?.length};
  });
}
function summary(w) {
  const s = w.stats();
  const distribution = list => list.map(r => ({label:(w.scene.actions.find(a => a.id === r.action)?.label || name(r.action)) + (r.to != null ? ' '+r.to+' BB' : ''), weight:number(r.weight), pct:number(r.pct)}));
  return {total:number(s.total), assigned:number(s.assigned), remaining:number(s.remaining), checkWeight:number(s.checkWeight), complete:s.complete,
    byAction:distribution(s.byAction), conditional:distribution(s.conditional)};
}
function draftLine(actions,index,id,m = {}) {
  const a = actions[index];
  return {id,index,action:a.id,label:a.label,sized:a.min != null && a.max != null,min:a.min ?? '',max:a.max ?? '',to:String(m.to ?? a.min ?? ''),pct:String(m.pct ?? 100),potPct:'50'};
}

function mixSignature(mix) {
  // Rows may have been entered in a different order for the same strategy.
  return mix.map(m => `${m.action}:${m.to ?? ''}:${m.pct}`).sort().join('|');
}
function handInfo(row) {
  return `${row.key} · 街初 ${number(row.entry)} / 节点 ${number(row.weight)} 个加权组合 · 扣除阻挡后 ${row.legal} 个合法组合`;
}

Page({
  data:{fields:[],scene:null,source:'',focus:'',comment:'',stage:'node',matrix:[],busy:'',error:'',...closed,...editor},
  onLoad() {
    this.w = createWorkbench(); this.version = 0; this.serial = 0; this.visible = true;
    this.refresh();
  },
  onShow() { this.visible = true; },
  onHide() { this.visible = false; this.invalidate(); this.setData(closed); },
  onUnload() { this.visible = false; ++this.version; },
  invalidate() { ++this.version; if (this.data.busy) this.setData({busy:''}); },
  refresh(extra = {}) {
    const w = this.w, scene = w.scene;
    const selection = scene ? this.selectionView({...this.data,...extra}) : {matrix:[]};
    this.setData({fields:configFields(w),scene,focus:w.focus,comment:w.comment,error:'',
      stats:scene ? summary(w) : null,
      boardFaces:scene ? cards(scene.board) : [],turns:scene ? lines(scene) : [],
      players:scene ? scene.players.map(p => ({...p, label:name(p.pos), hero:p.pos === scene.config.hero})) : [],
      actionNames:scene ? scene.actions.map(a => a.label) : [], ...extra,...selection});
  },
  async canReplace(content) {
    if (!this.w.comment && !this.data.dirty && !Object.values(this.w.allocation || {}).some(m => m.length)) return true;
    const version = this.version;
    const result = await new Promise(resolve => wx.showModal({title:'作废旧答案？',content,confirmText:'确认作废',success:r => resolve(r.confirm),fail:() => resolve(false)}));
    return result && this.visible && this.version === version;
  },
  async configure(e) {
    const key = dataset(e).key, f = this.data.fields.find(f => f.key === key), value = f?.ids[Number(e.detail.value)];
    if (value == null || value === this.w.config[key]) return;
    this.invalidate();
    if (!await this.canReplace('更改条件会清除当前题目、分配及点评。')) return;
    try {
      this.w.configure({[key]:value}); this.refresh({...editor,...closed,stage:'node',source:''});
    } catch (err) { this.setData({error:err.message}); }
  },
  async localQuestion() {
    this.invalidate();
    if (!await this.canReplace('生成本地新题后，原有分配及点评将被清除。')) return;
    try {
      this.w.start(Math.floor(Math.random()*0x80000000));
      this.refresh({...editor,...closed,stage:'node',source:'本地示例'});
    } catch (err) { this.setData({error:err.message}); }
  },
  modelQuestion() { return this.model('question'); },
  review() { return this.model('review'); },
  async model(kind) {
    if (this.data.busy || !this.visible) return;
    if (kind === 'review' && (!this.data.stats?.complete || this.data.dirty)) { this.setData({error:'请先应用草稿，并为每个有效格分配 100%。'}); return; }
    const version = ++this.version, initialTag = service.currentTag(), live = () => this.visible && this.version === version;
    if (kind === 'question' && (!await this.canReplace('模型出题成功后将覆盖本题、分配及点评。失败时保留。') || !live())) return;
    this.setData({busy:kind,error:''});
    let account, request;
    try {
      request = this.w.request(kind);
      account = await service.session();
      if (!live() || (initialTag && initialTag !== account) || service.currentTag() !== account) return;
      const response = await service.api('range-builder-'+kind,request.payload,account);
      if (!live() || service.currentTag() !== account) return;
      if (!request.accept(response)) throw Error('模型结果未通过当前题目校验。');
      this.refresh(kind === 'question' ? {...editor,...closed,stage:'node',source:'模型出题'} : {});
    } catch (err) {
      if (live() && (!account || account === service.currentTag())) {
        request?.failed(err.retry);
        this.setData({error:(err.message || '模型服务暂不可用') + (err.retry === 'restart' ? '；请勿重复调用。' : '；可重试或使用本地示例。')});
      }
    } finally { if (live()) this.setData({busy:''}); }
  },
  switchStage(e) {
    const stage = dataset(e).stage;
    if (['entry','node'].includes(stage)) this.setData({stage,matrix:rangeView(this.w,stage,this.data.selected),selectedInfo:''});
  },
  edit(patch) { this.invalidate(); this.setData({error:'',...patch}); },
  selectionView({expr,stage,dirty}) {
    const w = this.w, actions = w.scene.actions;
    let selected = [], error = '';
    try { selected = w.targets(expr); } catch (err) { error = err.message; }
    if (expr.trim() && !selected.length && !error) error = '没有匹配的有效手牌，请检查范围表达式。';
    const common = w.allocation[selected[0]] || [], signature = mixSignature(common);
    const mixed = selected.some(key => mixSignature(w.allocation[key] || []) !== signature);
    const view = {selected,mixed,error,matrix:rangeView(w,stage,selected),
      selectedInfo:selected.length === 1 ? handInfo(w.rows.find(r => r.key === selected[0])) : ''};
    if (!dirty) {
      // Blank frequencies offer legal choices without implying an assignment.
      view.mix = !selected.length ? [] : !mixed && common.length
        ? common.map(m => draftLine(actions,actions.findIndex(a => a.id === m.action),++this.serial,m))
        : actions.map((_,i) => draftLine(actions,i,++this.serial,{pct:''}));
    }
    return view;
  },
  select(expr) {
    this.edit({expr,freshPick:expr.trim() === '*',...this.selectionView({...this.data,expr})});
  },
  loadCell(e) {
    const key = dataset(e).key, row = this.w.rows.find(r => r.key === key);
    if (!row) return;
    if (this.data.stage !== 'node' || !(row.weight > 0)) {
      this.edit({selectedInfo:handInfo(row),error:row.weight > 0 ? '' : '这手牌不在节点范围，不能分配。'}); return;
    }
    const keys = new Set(this.data.freshPick ? [] : this.data.selected);
    if (keys.has(key)) keys.delete(key); else keys.add(key);
    this.select([...keys].join(','));
  },
  randomCell() {
    const available = this.w.rows.filter(r => r.weight > 0);
    if (available.length) this.select(available[Math.floor(Math.random()*available.length)].key);
  },
  expression(e) { this.select(e.detail.value); },
  fullRange() { this.select('*'); },
  addLine() {
    const actions = this.w.scene.actions, unused = actions.findIndex(a => !this.data.mix.some(m => m.action === a.id));
    const line = draftLine(actions,Math.max(0,unused),++this.serial);
    if (this.data.mix.length) line.pct = '';
    this.edit({mix:[...this.data.mix,line],dirty:true});
  },
  changeLine(e) {
    const {i,field} = dataset(e), mix = this.data.mix.slice(), m = mix[i];
    if (!m) return;
    if (field === 'action') mix[i] = draftLine(this.w.scene.actions,Number(e.detail.value),m.id,{pct:m.pct});
    else if (['pct','to','potPct'].includes(field)) mix[i] = {...m,[field]:e.detail.value};
    this.edit({mix,dirty:true});
  },
  removeLine(e) { this.edit({mix:this.data.mix.filter((_,i) => i !== Number(dataset(e).i)),dirty:true}); },
  onlyLine(e) {
    const m = this.data.mix[Number(dataset(e).i)];
    if (m) this.edit({mix:[{...m,pct:'100'}],dirty:true});
  },
  convertPot(e) {
    const i = Number(dataset(e).i), mix = this.data.mix.slice(), m = mix[i];
    if (!m?.sized) return;
    const scene = this.w.scene, fraction = Number(m.potPct)/100;
    if (!Number.isFinite(fraction) || fraction <= 0) { this.setData({error:'请输入正数底池百分比。'}); return; }
    const afterCheck = /check.*raise/i.test(m.action), facing = afterCheck ? scene.responseBet : scene.toCall;
    const heroPaid = scene.players.find(p => p.pos === scene.config.hero).paid;
    // Raise-to = already paid + call + fraction of the pot after calling.
    const to = Math.round((heroPaid+facing+fraction*(scene.pot+facing+(afterCheck ? scene.responseBet : 0)))*10)/10;
    mix[i] = {...m,to:String(to)}; this.edit({mix,dirty:true});
  },
  applyMix() { this.apply(false); }, clearMix() { this.apply(true); },
  apply(clear) {
    try {
      const expr = this.data.expr.trim();
      if (!this.data.selected.length) throw Error('请输入手牌范围，或点选矩阵中的有效格。');
      const active = this.data.mix.filter(m => m.pct.trim() !== '');
      if (!clear && !active.length) throw Error('请填写动作频率，或使用「清除所选分配」。');
      const mix = clear ? [] : active.map(m => {
        if (!(Number(m.pct) > 0) || (m.sized && !(Number(m.to) > 0))) throw Error('请填写动作百分比和合法尺度。');
        return {action:m.action,pct:Number(m.pct),...(m.sized && {to:Number(m.to)})};
      });
      this.w.apply(expr,mix); this.invalidate(); this.refresh({dirty:false,freshPick:true});
    } catch (err) { this.setData({error:err.message}); }
  },
  openBoard(e) {
    const board = this.data.draftBoard || this.w.scene.board;
    if (!board.length) return;
    this.invalidate(); this.showBoard(board.slice(),Number(dataset(e).i || 0));
  },
  showBoard(board,active) {
    const choices = exactChoices(board,active);
    this.setData({draftBoard:board,draftFaces:cards(board),active,suits:['黑桃','红桃','方块','梅花'].map((name,i) => ({name,cards:choices.slice(i*13,i*13+13)}))});
  },
  pickCard(e) {
    const card = dataset(e).card, board = this.data.draftBoard?.slice(), active = this.data.active;
    if (!board || !this.data.suits.some(s => s.cards.some(c => c.card === card && !c.disabled))) return;
    board[active] = card; this.showBoard(board,(active+1)%board.length);
  },
  randomBoard() {
    const n = this.data.draftBoard?.length;
    if (n) this.showBoard(randomExactGroup(Array(9).fill(''),4,n).slice(4,4+n),0);
  },
  cancelBoard() { this.setData(closed); },
  async confirmBoard() {
    const board = this.data.draftBoard;
    if (!board || board.every((c,i) => c === this.w.scene.board[i])) { this.cancelBoard(); return; }
    if (!await this.canReplace('保留行动线，按新公共牌重算范围；原有分配及点评将作废。')) return;
    try {
      this.invalidate(); this.w.setBoard(board.slice()); this.refresh({...closed,...editor,stage:'node'});
    } catch (err) { this.setData({error:err.message}); }
  }
});
