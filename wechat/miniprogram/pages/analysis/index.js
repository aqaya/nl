const {api}=require('../../lib/service');
const {comboCount} = require('../../lib/range');
const {OPEN_RANGES, games, situations, seatLabels, parseNaturalLanguage} = require('../../lib/range-charts');
const W = require('../../lib/range-workspace');
const tabs = [{id:'matrix',label:'矩阵'},{id:'charts',label:'建议与预设'},{id:'table',label:'分解表'},{id:'board',label:'牌面分析'}];
const groups = [{id:'pair',label:'对子'},{id:'suited',label:'同花'},{id:'off',label:'异花'}];
const suits = {s:'♠',h:'♥',d:'♦',c:'♣'};
const cardLabel = c => c ? c[0] + suits[c[1]] : '选牌';
const statLabels = {hit:'成牌或听牌',miss:'完全错过',made:'成牌',draw:'听牌',topPair:'顶对',set:'暗三',twoPair:'两对',straight:'顺子',flush:'同花',fh:'葫芦',quads:'四条'};
const colors = {raise:'#78b5ed',call:'#f2c869',allin:'#f18e86',fold:'#e4e9ef'};
const cell = (h,a) => {
  const pct = W.pctOf(a), color = colors[W.baseOf(a)];
  return {h, bg:pct === 100 ? color : `linear-gradient(90deg,${color} ${pct}%,#e4e9ef ${pct}%)`};
};
const ds = e => e.currentTarget.dataset;
const msg = e => e?.message || e?.errMsg || '云服务暂不可用';
const point = e => e.changedTouches?.[0] || e.touches?.[0];
const seatOptions = game => Object.keys(OPEN_RANGES[game]).map(id => ({id,label:game.startsWith('hu') && id === 'btn' ? 'BTN / SB (按钮兼小盲)' : seatLabels[id]}));
const actions = W.ACTIONS.map(id => ({id,label:W.labels[id]}));
const weighted = grid => Object.entries(grid).reduce((sum,[h,a]) => sum + comboCount(h)*W.pctOf(a)/100, 0);
Page({
  data:{tabs,tab:'matrix',actions,groups,group:'pair',games,situations,gameIdx:0,seatIdx:3,sitIdx:0,seats:seatOptions(games[0].id),
    brush:'cycle',weight:'100',rectangle:false,quick:'',nl:'',cloudAI:false,busyAI:false,
    compact:false,editor:null,batch:false,batchRange:'',batchCount:'',slot:-1,feedback:'',prefStatus:'',prefBusy:false,prefReady:false},
  onLoad() {
    this.w = W.newWorkspace(); this.saved = {}; this.revision = 0; this.epoch = 0;
    this.renderPresets(); this.render();
  },
  onShow() { this.visible = true; return this.readPrefs(); },
  onHide() {
    this.visible = false; this.epoch++;
    if (this.gesture) this.paintCancel();
    if (this.data.busyAI) this.tell('已离开页面，未应用待返回的 AI 答复。');
    this.saved = {}; this.renderPresets(); this.setData({prefReady:false,prefBusy:false,busyAI:false});
  },
  onUnload() { this.visible = false; this.epoch++; this.gesture = null; },
  valid(epoch) { return this.visible && this.epoch === epoch; },
  tell(feedback) { this.setData({feedback}); },
  field(e) {
    const key = ds(e).key;
    if (key === 'nl') this.revision++;
    this.setData({[key]:e.detail.value});
  },
  goTab(e) { this.setData({tab:ds(e).id,editor:null,slot:-1}); this.render(); },
  openTools() { wx.navigateTo({url:'/tools/pages/index/index?tool=rankings'}); },
  openSettings() { wx.navigateTo({url:'/pages/settings/index'}); },
  render() {
    const w = this.w, total = weighted(w.grid), tab = this.data.tab;
    const view = {gridCount:Object.keys(w.grid).length,tableCount:Object.keys(w.table).length,gridCombos:W.fmt(total),gridPct:(total/1326*100).toFixed(2)};
    if (tab === 'matrix') view.cells = W.HANDS.map(h => cell(h,w.grid[h]));
    if (tab === 'table') {
      const b = W.breakdown(w);
      view.rows = b.rows.filter(r => r.group === this.data.group && (!this.data.compact || r.active))
        .map(r => ({...r,effective:W.fmt(r.effective),total:W.fmt(r.total)}));
      view.totals = groups.map(g => ({...g,used:W.fmt(b.groups[g.id].used),possible:W.fmt(b.groups[g.id].possible)}));
      Object.assign(view,{used:W.fmt(b.used),possible:W.fmt(b.possible),usePct:b.possible ? (100*b.used/b.possible).toFixed(1)+'%' : '—'});
    }
    if (tab === 'board') {
      const {legal,missing,stats} = W.gridStats(w.grid,w.board);
      view.slots = w.board.map((c,i) => ({i,label:cardLabel(c),suit:c[1] || '',street:['翻牌 1','翻牌 2','翻牌 3','转牌','河牌'][i]}));
      view.deck = W.DECK.map(c => ({c,label:cardLabel(c),suit:c[1],disabled:w.board.includes(c) && w.board[this.data.slot] !== c}));
      view.metrics = Object.entries(statLabels).map(([id,label]) => ({id,label,value:stats?.totalWeight ? ((id === 'miss' ? stats.totalWeight-stats.hit : stats[id])*100/stats.totalWeight).toFixed(1)+'%' : '—'}));
      Object.assign(view,{legal,missing});
    }
    this.setData(view);
  },
  change(note, gridChanged = false) {
    this.revision++;
    if (gridChanged && !this.w.seeded && Object.keys(this.w.grid).length) W.syncFromGrid(this.w);
    if (note !== undefined) this.tell(note);
    this.render();
  },
  setBrush(e) { this.setData({brush:ds(e).id}); },
  rectangle(e) { this.setData({rectangle:e.detail.value}); },
  brushAction(hand) {
    if (!W.freq(this.data.weight)) { this.tell('频率须为 0 至 100 的数字。'); return null; }
    let a = this.data.brush;
    if (a === 'cycle') a = W.ACTIONS[(W.ACTIONS.indexOf(W.baseOf(this.w.grid[hand]))+1) % 4];
    return W.actionOf(a,Number(this.data.weight));
  },
  // Measure at touch start (the page can scroll). Keep the model unchanged until release;
  // touch cancellation or a shrinking rectangle therefore never leaves stray painted cells.
  paintStart(e) {
    const i = Number(ds(e).i), action = this.brushAction(W.HANDS[i]);
    if (!action) return;
    const g = this.gesture = {start:i,last:i,action,path:new Set([i]),preview:new Set(),rect:null,pending:[]};
    this.paintPreview(g);
    wx.createSelectorQuery().in(this).select('#matrix').boundingClientRect(rect => {
      if (this.gesture !== g) return;
      if (!rect?.width || !rect.height) { this.paintCancel(); return; }
      g.rect = rect; g.pending.forEach(p => this.paintPoint(g,p)); g.pending = [];
      if (g.ended) this.commitPaint(g); else this.paintPreview(g);
    }).exec();
  },
  paintPoint(g,p) {
    if (!p) return;
    if (!g.rect) { g.pending.push({clientX:p.clientX,clientY:p.clientY}); return; }
    const r = g.rect;
    const clamp = n => Math.max(0,Math.min(12,Math.floor(n*13)));
    const row = clamp((p.clientY-r.top)/r.height), col = clamp((p.clientX-r.left)/r.width);
    const lr = Math.floor(g.last/13), lc = g.last%13, steps = Math.max(Math.abs(lr-row),Math.abs(lc-col));
    for (let j=1;j<=steps;j++) g.path.add(13*Math.round(lr+(row-lr)*j/steps)+Math.round(lc+(col-lc)*j/steps));
    g.last = row*13+col;
  },
  painted(g) {
    if (!this.data.rectangle) return g.path;
    const set = new Set(), a = Math.floor(g.start/13), b = Math.floor(g.last/13), x = g.start%13, y = g.last%13;
    for (let r=Math.min(a,b);r<=Math.max(a,b);r++) for (let c=Math.min(x,y);c<=Math.max(x,y);c++) set.add(13*r+c);
    return set;
  },
  paintPreview(g) {
    const next = this.painted(g), patch = {};
    for (const i of next) if (!g.preview.has(i)) patch[`cells[${i}].bg`] = cell(W.HANDS[i],g.action).bg;
    for (const i of g.preview) if (!next.has(i)) patch[`cells[${i}].bg`] = cell(W.HANDS[i],this.w.grid[W.HANDS[i]]).bg;
    g.preview = new Set(next); if (Object.keys(patch).length) this.setData(patch);
  },
  paintMove(e) { const g = this.gesture; if (g) { this.paintPoint(g,point(e)); this.paintPreview(g); } },
  paintEnd(e) {
    const g = this.gesture; if (!g) return;
    if (g.rect || g.pending.length) this.paintPoint(g,point(e));
    if (!g.rect && g.pending.length) { g.ended = true; return; }
    this.commitPaint(g);
  },
  commitPaint(g) {
    const indices = this.painted(g); this.gesture = null;
    for (const i of indices) W.assign(this.w.grid,W.HANDS[i],g.action);
    this.change(`${indices.size} 种手牌已设为${W.labels[W.baseOf(g.action)]} ${W.pctOf(g.action)}%。`,true);
  },
  paintCancel() { this.gesture = null; this.render(); },
  clearGrid() { this.w.grid = {}; this.change('已清空矩阵，分解表不变。'); },
  randomQuick() { this.setData({quick:W.randomRange()}); },
  quickAdd() {
    if (!W.freq(this.data.weight)) return this.tell('频率须为 0 至 100 的数字。');
    const a = this.data.brush === 'cycle' ? 'raise' : this.data.brush;
    const entries = Object.entries(W.rangeFrom(this.data.quick,a,Number(this.data.weight)));
    if (!entries.length) return this.tell('未识别手牌，例如 JJ+, A2s-A5s, KQs:50。');
    entries.forEach(([h,v]) => W.assign(this.w.grid,h,v)); this.setData({quick:''}); this.change(`已应用 ${entries.length} 种手牌。`,true);
  },
  scenario() {
    const d = this.data; return {game:games[d.gameIdx].id,pos:d.seats[d.seatIdx].id,sit:situations[d.sitIdx].id};
  },
  selectScenario(game,pos,sit) {
    const seats = seatOptions(game), i = seats.findIndex(s => s.id === pos);
    this.setData({gameIdx:games.findIndex(g => g.id === game),seats,seatIdx:i < 0 ? seats.findIndex(s => s.id === 'btn') : i,sitIdx:situations.findIndex(s => s.id === sit)});
    this.revision++;
  },
  picker(e) {
    const {game,pos,sit} = this.scenario(), i = Number(e.detail.value), field = ds(e).key;
    this.selectScenario(field === 'game' ? games[i].id : game,field === 'pos' ? this.data.seats[i].id : pos,field === 'sit' ? situations[i].id : sit);
  },
  applyChart() {
    const {game,pos,sit} = this.scenario(), str = W.lookup(game,pos,sit);
    if (str === undefined) { this.tell('该位置或场景暂无内置范围，矩阵未改变。'); return false; }
    if (!str && sit !== 'open') { this.tell(`${pos.toUpperCase()} 在此场景应弃牌，矩阵未改变。`); return false; }
    this.w.grid = W.rangeFrom(str);
    this.change(pos === 'bb' && sit === 'open' ? '前位全部弃牌，大盲直接赢池，没有首个加注（RFI）机会。' : `${pos.toUpperCase()} · ${situations[this.data.sitIdx].label}：已应用 ${Object.keys(this.w.grid).length} 种手牌。`, true);
    return true;
  },
  finishAI(epoch,rev) {
    if (!this.valid(epoch)) return;
    const pending = this.data.feedback === '云端顾问正在分析…' || this.data.feedback === '正在按当前牌面分析分解表…';
    if (this.revision !== rev && pending) this.tell('输入或范围已改变，已忽略旧的 AI 答复。');
    this.setData({busyAI:false});
  },
  setAI(e) { this.revision++; this.setData({cloudAI:e.detail.value}); },
  async analyzeNL() {
    const input = this.data.nl.trim(); if (!input) return this.tell('请先输入场景描述。');
    if (this.data.busyAI) return;
    const cur = this.scenario(), parsed = parseNaturalLanguage(input,cur.game,cur.sit);
    const game = parsed.gameType || cur.game, open = OPEN_RANGES[game];
    const pos = parsed.position || (open && cur.pos in open ? cur.pos : 'btn'), sit = parsed.situation || cur.sit;
    const valid = !!open && pos in open;
    if (valid) this.selectScenario(game,pos,sit);
    if (!this.data.cloudAI || (parsed.standardOpen && valid)) {
      if (!valid) return this.tell('该桌型、筹码深度或位置没有内置范围。');
      if (!(parsed.gameType || parsed.position || parsed.situation)) return this.tell('未识别场景；请指定位置、场景，或启用云端 AI。');
      return this.applyChart();
    }
    const rev = this.revision, epoch = this.epoch;
    this.setData({busyAI:true,feedback:'云端顾问正在分析…'});
    try {
      const {text} = await api('ai',{kind:'range',prompt:`你是德州扑克范围顾问。桌型 ${game}，位置 ${pos}，场景 ${sit}。用户描述：${input}\n仅输出逗号分隔范围，例如 JJ+, AQs, A5s:50, AKo。边缘牌用 :百分比 表示频率，不要解释。`});
      if (!this.valid(epoch) || rev !== this.revision) return;
      const range = W.rangeFrom(String(text || '').replace(/```[a-z]*|```/gi,' ').trim());
      if (!Object.keys(range).length) throw Error('未返回可识别范围');
      this.w.grid = range; this.change(`云端顾问已生成 ${Object.keys(range).length} 种手牌。`,true);
    } catch (e) {
      if (!this.valid(epoch) || rev !== this.revision) return;
      const applied = valid && this.applyChart(); this.tell(`AI 不可用：${msg(e)}。${applied ? '已回退到内置建议。' : '未修改矩阵。'}`);
    } finally { this.finishAI(epoch,rev); }
  },
  renderPresets() {
    this.setData({presets:W.PRESET_POS.map(id => ({id,label:id.toUpperCase(),custom:typeof this.saved[id] === 'string',pct:(weighted(W.preset(id,this.saved))/1326*100).toFixed(1)}))});
  },
  async readPrefs() {
    if (this.data.prefBusy) return;
    const epoch = this.epoch;
    this.setData({prefBusy:true,prefReady:false,prefStatus:'读取当前用户的预设…'});
    try {
      const {presets} = await api('prefs-get',{});
      if (!this.valid(epoch)) return;
      this.saved = presets || {}; this.renderPresets(); this.setData({prefReady:true,prefStatus:'已读取当前用户预设'});
    } catch (e) {
      if (!this.valid(epoch)) return;
      this.saved = {}; this.renderPresets(); this.setData({prefStatus:`仅读取出厂表；云端读取失败：${msg(e)}`});
    } finally { if (this.valid(epoch)) this.setData({prefBusy:false}); }
  },
  loadPreset(e) {
    const id = ds(e).id; this.w.grid = W.preset(id,this.saved); this.change(`已应用 ${id.toUpperCase()} 快捷开池表。`,true);
  },
  savePreset(e) { return this.writePrefs(ds(e).id,W.serializePreset(this.w.grid)); },
  resetPresets() { wx.showModal({title:'恢复出厂预设',content:'删除当前用户的五个自定义开池表？不修改矩阵或分解表。',success:r => { if (r.confirm && this.visible) this.writePrefs(null); }}); },
  async writePrefs(pos,str) {
    if (this.data.prefBusy || !this.data.prefReady) return;
    const epoch = this.epoch; this.setData({prefBusy:true,prefStatus:'正在保存…'});
    try {
      // Read before replacing the map: preserve the owner's other (including legacy) slots.
      const next = pos ? {...(await api('prefs-get',{})).presets,[pos]:str} : {};
      if (!this.valid(epoch)) return;
      if (!(await api('prefs-set',{presets:next})).ok) throw Error('保存未确认');
      if (!this.valid(epoch)) return;
      this.saved = next; this.renderPresets(); this.setData({prefStatus:pos ? `已保存 ${pos.toUpperCase()} 预设` : '已恢复出厂预设'});
    } catch (e) { if (this.valid(epoch)) this.setData({prefStatus:'云端保存失败：'+msg(e)}); }
    finally { if (this.valid(epoch)) this.setData({prefBusy:false}); }
  },
  selectGroup(e) { this.setData({group:ds(e).id}); this.render(); },
  setCompact(e) { this.setData({compact:e.detail.value}); this.render(); },
  tableOp(e) {
    const op = ds(e).op, w = this.w; w.seeded = true;
    if (op === 'pull') { W.syncFromGrid(w); this.setData({compact:false}); }
    if (op === 'push') W.syncToGrid(w);
    if (op === 'reset') { W.resetTable(w); this.setData({compact:false}); }
    if (op === 'all') Object.keys(w.table).forEach(h => { w.used[h] = true; });
    if (op === 'none') w.used = {};
    if (op === 'filter') { Object.keys(w.table).filter(h => !w.used[h]).forEach(h => W.removeHand(w,h)); this.setData({compact:true}); }
    this.change({pull:'已用矩阵替换分解表。',push:'已推送动作与频率到矩阵（不含中性牌）。',reset:'已重置为 169 种中性手牌，均未勾选。',all:'已勾选全部范围内手牌。',none:'已取消全部勾选。',filter:'已移除未勾选手牌。'}[op]);
  },
  toggleBatch() { this.setData({batch:!this.data.batch}); },
  randomBatch() {
    const hands = Object.keys(this.w.table), selected = [];
    if (!hands.length) return this.tell('分解表没有可选手牌。');
    const n = 1 + Math.floor(Math.random()*Math.min(12,hands.length));
    while (selected.length < n) selected.push(hands.splice(Math.floor(Math.random()*hands.length),1)[0]);
    this.setData({batchRange:selected.join(', ')});
  },
  applyBatch(e) {
    const w = this.w, op = ds(e).op, targets = this.data.batchRange.trim();
    const hands = (targets ? Object.keys(W.rangeFrom(targets)) : Object.keys(w.used).filter(h => w.used[h])).filter(h => w.table[h]);
    if (!hands.length) return this.tell('批量操作未匹配范围内手牌。填写手牌，或先勾选后留空。');
    const n = Number(this.data.batchCount);
    if (op === 'count' && (!this.data.batchCount.trim() || !Number.isFinite(n) || n < 0)) return this.tell('请输入非负的基础组合数。');
    for (const h of hands) {
      if (op === 'count') w.counts[h] = Math.min(comboCount(h),n);
      else w.used[h] = op === 'select';
    }
    this.change(`已批量${{count:'更新组合数',select:'勾选',unselect:'取消勾选'}[op]}：${hands.length} 种手牌。`);
  },
  toggleUsed(e) { const h = ds(e).h; if (this.w.table[h]) { this.w.used[h] = !this.w.used[h]; this.change(); } },
  edit(e) {
    const h = ds(e).h, row = W.tableRow(this.w,h);
    this.setData({editor:{old:h,hand:h,action:row.active ? row.action : 'raise',pct:String(row.pct),raw:String(row.raw),used:row.used}});
  },
  editField(e) { this.setData({['editor.'+ds(e).key]:e.detail.value}); },
  editAction(e) { this.setData({'editor.action':ds(e).id}); },
  randomHand() { const h = W.HANDS[Math.floor(Math.random()*169)]; this.setData({'editor.hand':h,'editor.raw':String(comboCount(h))}); },
  closeEdit() { this.setData({editor:null}); },
  commitEdit() {
    const ed = this.data.editor, raw = Number(ed.raw), keys = Object.keys(W.rangeFrom(ed.hand));
    if (keys.length !== 1 || !/^(?:10|[akqjt2-9]){2}[so]?$/i.test(ed.hand.trim())) return this.tell('请输入单一合法手牌，如 JJ、AKs 或 ATo。');
    const h = keys[0];
    if (!W.freq(ed.pct) || ed.raw === '' || !Number.isFinite(raw) || raw < 0 || raw > comboCount(h)) return this.tell(`频率须为 0–100，基础组合数须为 0–${comboCount(h)}。`);
    const w = this.w; w.seeded = true;
    if (ed.old !== h) W.removeHand(w,ed.old);
    if (ed.action === 'fold') W.removeHand(w,h);
    else { w.table[h] = W.actionOf(ed.action,Number(ed.pct)); w.counts[h] = raw; w.used[h] = ed.used; }
    this.closeEdit(); this.change(`${h} 的分解表设置已更新。`);
  },
  async top70() {
    if (this.data.busyAI) return;
    const rows = W.breakdown(this.w).rows.filter(r => r.active), total = rows.reduce((s,r) => s+r.effective,0);
    if (!total) return this.tell('分解表没有有效组合，先同步矩阵或编辑手牌。');
    const rev = this.revision, epoch = this.epoch;
    this.setData({busyAI:true,feedback:'正在按当前牌面分析分解表…'});
    try {
      const {text} = await api('ai',{kind:'recommend',prompt:`公共牌：${this.w.board.filter(Boolean).join(' ') || '无'}。按牌力、成牌及听牌价值挑选以下范围前 70% 的有效组合，目标 ${W.fmt(total*0.7)} / ${W.fmt(total)}。每项为手牌与最大有效组合数：\n${rows.map(r=>r.key+' '+W.fmt(r.effective)).join('\n')}\n只返回 JSON 对象，包含每种手牌，值为保留组合数（可为小数，0 到该牌上限），如 {"AA":3,"AKs":0}。`});
      if (!this.valid(epoch) || this.revision !== rev) return;
      const kept = W.recommendation(this.w,text); this.change(`AI 保留并勾选 ${W.fmt(kept)} / ${W.fmt(total)} 个有效组合。`);
    } catch (e) { if (this.valid(epoch) && this.revision === rev) this.tell(`AI 推荐失败，分解表未改变：${msg(e)}`); }
    finally { this.finishAI(epoch,rev); }
  },
  openSlot(e) { this.setData({slot:Number(ds(e).i)}); this.render(); },
  closeSlot() { this.setData({slot:-1}); },
  pickCard(e) {
    const i = this.data.slot, c = ds(e).c || '';
    if (i < 0 || (c && (!W.DECK.includes(c) || this.w.board.some((v,j) => v === c && i !== j)))) return;
    this.w.board[i] = c; this.closeSlot(); this.change('已更新公共牌。');
  },
  randomBoard(e) { this.w.board = W.randomStage(this.w.board,ds(e).stage); this.closeSlot(); this.change('已随机生成该街公共牌。'); },
  clearBoard() { this.w.board = ['','','','','']; this.closeSlot(); this.change('已清空五张公共牌。'); },
  block(e) {
    if (ds(e).op === 'clear') { this.w.counts = {}; this.change('已清除组合数覆盖，按当前牌面与频率计算。'); }
    else { const n = W.blockers(this.w); if (n === null) return this.tell('请先选择公共牌。'); this.change(`已按当前牌面重算分解表，扣除 ${n} 个阻塞组合。`); }
  }
});
