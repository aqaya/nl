const {createWorkbench,reachLabel,tableView} = require('../../range-builder-workbench');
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
const idle = {dirty:false, selected:[], selectedInfo:'', spec:null, count:'', to:'', editing:false, batch:null, total:0, allSelected:false};
const editor = {...idle, presets:[]};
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
function tableData(scene) {
  if (!scene) return {players:[],folded:'',turns:[]};
  const {players,folded,streetTurns} = tableView(scene,name);
  const turns = streets.slice(0,streets.indexOf(scene.config.street)+1).map(street => ({
    street:name(street),turns:streetTurns(street,l => {
      const amount = l.to > 0 && l.action !== 'check' ? ' 至 '+number(l.to)+' BB' : '';
      return `${name(l.pos)} · ${name(l.action)}${amount} · 池 ${number(l.pot)} BB`;
    })
  }));
  return {players,folded,turns};
}
function rangeView(w, stage, selected) {
  const chosen = new Set(stage === 'node' ? selected : []);
  return w.rows.map(row => {
    const key = row.key;
    const weight = stage === 'entry' ? row.entry : row.weight;
    const plan = stage === 'node' && w.strategy(row);
    const label = plan ? `${plan.count}/${plan.total}` : reachLabel(weight);
    return {key,value:number(weight),label,available:weight > 0,chosen:chosen.has(key),assigned:!!plan};
  });
}
function summary(w) {
  const s = w.stats();
  const distribution = list => list.map(r => ({label:(w.scene.actions.find(a => a.id === r.action)?.label || name(r.action)) + (r.to != null ? ' '+r.to+' BB' : ''), weight:number(r.weight)}));
  return {total:number(s.total), assigned:number(s.assigned), remaining:number(s.remaining), checkWeight:number(s.checkWeight), complete:s.complete,
    byAction:distribution(s.byAction), conditional:distribution(s.conditional)};
}
function handInfo(row) {
  return `${row.key} · 街初 ${row.entry} 组 / 节点 ${row.weight} 组 · 扣除阻挡后 ${row.legal} 个合法组合`;
}

Page({
  data:{fields:[],scene:null,source:'',focus:'',comment:'',stage:'node',matrix:[],busy:'',error:'',cloudCheck:'',...closed,...editor},
  onLoad() {
    this.w = createWorkbench(); this.version = 0; this.visible = true;
    this.refresh();
  },
  onShow() { this.visible = true; },
  onHide() { this.visible = false; this.invalidate(); this.setData({...closed,cloudCheck:''}); },
  onUnload() { this.visible = false; ++this.version; },
  invalidate() { ++this.version; if (this.data.busy) this.setData({busy:''}); },
  refresh(extra = {}) {
    const w = this.w, scene = w.scene;
    const matrix = scene ? rangeView(w,extra.stage || this.data.stage,[]) : [];
    if (scene && extra.presets) extra.presets = scene.actions.map(a => ({...a,to:String(a.min ?? '')}));
    this.setData({fields:configFields(w),scene,focus:w.focus,comment:w.comment,error:'',
      stats:scene ? summary(w) : null,rest:scene ? w.remainderAction() : '',
      boardFaces:scene ? cards(scene.board) : [],...tableData(scene),
      ...idle,...extra,matrix});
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
  async checkCloud() {
    if (this.data.busy || !this.visible) return;
    const version = ++this.version, live = () => this.visible && this.version === version;
    this.setData({busy:'check',cloudCheck:'',error:''});
    try {
      const account = await service.checkConnection();
      if (live() && service.currentTag() === account) this.setData({
        cloudCheck:account ? 'poker 云函数连接正常，登录校验通过。未调用模型。' : 'poker 云函数连接正常。当前未登录，模型出题和点评需登录。',
        cloudGuest:!account
      });
    } catch (err) {
      if (live()) this.setData({error:err.message || '云连接检查失败。'});
    } finally { if (live()) this.setData({busy:''}); }
  },
  modelQuestion() { return this.model('question'); },
  review() { return this.model('review'); },
  async model(kind) {
    if (this.data.busy || !this.visible) return;
    if (kind === 'review' && (!this.data.stats?.complete || this.data.batch || this.data.dirty)) { this.setData({error:'请先应用草稿，并为每个有效格选择策略。'}); return; }
    const version = ++this.version, initialTag = service.currentTag(), live = () => this.visible && this.version === version;
    if (kind === 'question' && (!await this.canReplace('模型出题成功后将覆盖本题、分配及点评。失败时保留。') || !live())) return;
    this.setData({busy:kind,error:'',cloudCheck:''});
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
        // 旧版 poker 路由只返回这条错误文案，请求尚未到达模型。
        let error = err.message || '模型服务暂不可用。';
        if (error === '不支持的训练操作。') {
          error = '当前云环境尚不支持范围构建的模型出题和点评。请联系管理员核对云环境并更新 poker 云函数。仍可使用本地示例。';
        } else if (err.cloudFailure) {
          error += ' 请先检查云连接，不要连续提交。';
        } else if (err.retry === 'restart') error += '请勿重复调用。';
        else if (!err.status || err.retry === 'new') error += '可重试或使用本地示例。';
        this.setData({error});
      }
    } finally { if (live()) this.setData({busy:''}); }
  },
  switchStage(e) {
    const stage = dataset(e).stage;
    if (!this.data.batch && ['entry','node'].includes(stage)) this.setData({stage,matrix:rangeView(this.w,stage,this.data.selected),selectedInfo:''});
  },
  edit(patch) { this.invalidate(); this.setData({error:'',...patch}); },
  changePreset(e) {
    if (this.data.batch) return;
    const presets = this.data.presets.map(a => {
      if (a.id !== dataset(e).action || a.min === a.max) return a;
      const to = e.detail.value, size = Number(to);
      return {...a,to,invalid:!(size >= a.min && size <= a.max && Number.isInteger(size*10))};
    });
    this.setData({presets});
  },
  startBatch(e) {
    const {stage,batch,editing,presets} = this.data;
    const preset = presets.find(a => a.id === dataset(e).action);
    if (stage !== 'node' || batch || editing || !preset || preset.invalid) return;
    this.invalidate();
    this.setData({...idle,batch:preset,error:'',matrix:rangeView(this.w,stage,[])}, () => {
      wx.pageScrollTo({selector:'#hand-picker',duration:200});
    });
  },
  selectBatch(keys) {
    const selected = [], matrix = rangeView(this.w,'node',keys);
    let total = 0, allSelected = true;
    for (const cell of matrix) {
      if (!cell.available) continue;
      if (!cell.chosen) { allSelected = false; continue; }
      selected.push(cell.key); total += cell.value;
    }
    this.edit({matrix,selected,total,allSelected,dirty:selected.length > 0});
  },
  toggleAll() {
    if (this.data.batch) this.selectBatch(this.data.allSelected ? [] : this.w.targets('*'));
  },
  cancelStrategy() {
    this.setData({...idle,error:'',matrix:rangeView(this.w,this.data.stage,[])});
  },
  loadCell(e) {
    const key = dataset(e).key, row = this.w.rows.find(r => r.key === key);
    if (!row || (this.data.batch && !row.weight)) return;
    if (this.data.stage !== 'node' || !(row.weight > 0)) {
      this.edit({selectedInfo:handInfo(row),error:row.weight > 0 ? '' : '这手牌不在节点范围，不能分配。'}); return;
    }
    if (this.data.batch) {
      const keys = new Set(this.data.selected);
      if (keys.has(key)) keys.delete(key); else keys.add(key);
      this.selectBatch(keys); return;
    }
    const w = this.w, rest = w.remainderAction();
    this.edit({...w.selection(key),editing:true,dirty:false,rest,restLabel:w.scene.actions.find(a => a.id === rest).label,
      selectedInfo:handInfo(row),matrix:rangeView(w,'node',[key])});
  },
  chooseStrategy(e) {
    const {presets,rest,count,defaultCount,spec:old} = this.data;
    const spec = presets.find(a => a.id === dataset(e).action);
    if (!spec) return;
    this.edit({spec,count:spec.id === rest ? '0' : old?.id === rest ? defaultCount : count,
      to:spec.to,dirty:true});
  },
  changeCount(e) { this.edit({count:e.detail.value,dirty:true}); },
  stepCount(e) {
    const {count,limit} = this.data;
    const next = (count === '' ? limit : Number(count)) + Number(dataset(e).delta);
    this.edit({count:String(Math.max(0,Math.min(limit,next))),dirty:true});
  },
  changeSize(e) { this.edit({to:e.detail.value,dirty:true}); },
  presetSize(e) {
    const to = this.w.presetSize(this.data.spec,Number(dataset(e).fraction));
    this.edit({to:String(to),dirty:true});
  },
  applyStrategy() { this.apply(false); }, clearStrategy() { this.apply(true); },
  apply(clear) {
    try {
      const {selected,spec,count,to,stage,batch} = this.data;
      if (stage !== 'node' || !selected.length) throw Error('请点选节点矩阵中的有效格。');
      if (batch) {
        this.w.applyStrategy(selected.join(','),batch.id,null,batch.min != null ? Number(batch.to) : undefined);
      } else if (clear) this.w.apply(selected[0],[]);
      else {
        if (count === '') throw Error('请填写组合数。');
        this.w.applyStrategy(selected[0],spec?.id,Number(count),spec?.min != null ? Number(to) : undefined);
      }
      this.invalidate(); this.refresh();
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
