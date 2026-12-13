const service = require('../../lib/service');
const live = require('../../lib/live');
const TURN_MS = 30000, CARD_MS = 60000;
const emptyStats = () => ({hands:0,wins:0,net:0,rate:'—'});
const emptyTable = {active:false,hasHand:false,settled:false,handId:'',turn:'',table:[],rows:[],coachRows:[],board:'',result:'',potLines:[],mine:false,publicLine:'',seconds:0,
  pot:0,street:'',community:[],betTotal:0,raiseLabel:'下注',settingsOpen:false,sizeChoices:[],sizeMenu:[],sizeIndex:-1,call:0,timeCardUsed:false,archivePending:false};
const { abBestHandFrom7 } = require('../../lib/cards');
const { POS, STACKS, bb, uuid, chooseSeat, createHand, limits, legalAction, sizes, act, resign, perspective } = require('../../lib/arena');
const { localDecision } = require('../../lib/arena-policy');

const modes = ['random','sequential', ...POS];
const streets = {preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌'};
const verbs = {fold:'弃牌', check:'过牌', call:'跟注', raise:'加注到', bet:'下注到', allin:'全下到'};
const cardText = cards => cards.map(c => c[0] + ({s:'♠',h:'♥',d:'♦',c:'♣'})[c[1]]).join('  ');
const seatNames = ['你','机器人 C','机器人 D','机器人 E','机器人 A','机器人 B'];
const previewSeats = seatNames.map((label,slot) => ({label,slot,pos:`preview-${slot}`}));
const potKeys = [0.3,0.5,0.7,1,'all'];
const scaleKeys = [1/3,0.5,2,3];
const actionText = a => verbs[a.action] + (a.amount ? ` ${a.amount} BB` : '');
const signed = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}`;
const moveOnly = ({action, amount}) => ({action, amount});
const fallbackReason = err => /额度已用完/.test(err?.message) ? '今日额度已用完' : /当前为离线模式|尚未配置微信云开发/.test(err?.message) ? '离线模式' : '模型不可用';
function sinceHero(h) {
  const street = h.actions.filter(a => a.street === h.street), last = street.map(a => a.pos).lastIndexOf(h.heroPos);
  const steps = [], folds = [];
  const flush = () => { if (folds.length) steps.push(folds.splice(0).join('、') + ' 弃牌'); };
  for (const a of street.slice(last + 1)) {
    if (a.action === 'fold') folds.push(a.pos.toUpperCase());
    else { flush(); steps.push(a.pos.toUpperCase() + ' ' + actionText(a)); }
  }
  flush(); return steps.join(' → ') || '本街你先行动';
}
const turnKey = p => `${p.hand.handId}/${p.hand.actions.length}/${p.epoch}`;
function prompt(kind, ctx, actual) {
  const task = kind === 'coach' ? `独立点评玩家的实际行动 ${JSON.stringify(moveOnly(actual))}，用中文返回 {"comment":"简短点评","rationale":"策略依据"}。` :
    '你是当前行动者。根据位置、牌面、行动线和合法尺度，在 fold/check/call/bet/raise/allin 中选择，返回 {"action":"动作","amount":数字,"rationale":"简明策略依据"}。';
  return `无限注德州扑克训练。${task} 只用以下行动前信息，不假定对手底牌或未来发牌。单位 BB；call 是追加额，bet/raise/allin 是本街总额，短全下除外须达到 min。只输出 JSON。\n${JSON.stringify(ctx)}`;
}

Page({
  data: { stacks: STACKS, stackIndex: 1, seatsMenu: ['随机','顺序轮转',...POS.map(p => p.toUpperCase())], seatIndex: 0,
    ...emptyTable, previewSeats, potKeys, mode:'loading', status:'正在核验账号…', stats:emptyStats(), lastSave:'', syncMessage:'' },
  onLoad() {
    this.visible = false; this.epoch = 0; this.visit = 0; this.owner = null;
    this.resetTable();
    this.networkChange = ({isConnected}) => { if (isConnected && this.visible && this.data.mode !== 'offline') this.connect(); };
    wx.onNetworkStatusChange?.(this.networkChange);
  },
  resetTable() {
    this.hand = null; this.cloudTurn = null; this.notes = {}; this.coaches = {}; this.openNote = 0;
    this.nextPos = null; this.stats = emptyStats(); this.saveId = null; this.saveMessage = ''; this.archivePending = false;
  },
  onShow() { this.visible = true; return this.connect(); },
  async connect() {
    if (!this.visible) return;
    const visit = ++this.visit;
    this.invalidate(); this.pauseCoaches();
    this.setData({...emptyTable,mode:'loading',status:'正在核验账号…',stats:emptyStats(),lastSave:'',syncMessage:''});
    let tag;
    try {
      if (!service.ready()) throw Error('尚未配置微信云开发。');
      tag = await service.session(true);
      if (!tag) throw Error('请先登录。');
    } catch (e) {
      if (visit !== this.visit) return;
      if (this.owner === '' && this.hand) return this.useOffline();
      this.setData({mode:'guest',status:`${e.message || '账号未核验'} 可选择离线练习，不上传牌局。`});
      return;
    }
    if (visit !== this.visit) return;
    if (tag !== this.owner) { this.resetTable(); this.owner = tag; }
    try {
      const {hand,offline} = await live.open(tag);
      if (visit !== this.visit) return;
      if (service.currentTag() !== tag) throw Error('账号已变更，请重新连接。');
      // open() is authoritative; retain a displayed local settlement only after its active checkpoint is gone.
      if (hand && !(this.archivePending && this.hand?.handId === hand.handId && this.hand.turnSeq === hand.turnSeq)) {
        if (this.hand?.handId !== hand.handId || JSON.stringify(this.hand.actions) !== JSON.stringify(hand.actions)) {
          this.notes = {}; this.coaches = {}; this.openNote = 0;
        }
        this.archivePending = false; this.hand = hand;
      } else if (!hand && !this.hand?.result) this.hand = null;
      this.setData({mode:'online',status:'选择筹码和位置，开始一手。',stats:this.stats,lastSave:this.saveMessage,
        syncMessage:offline ? '网络不可用，已恢复本机进度。' : ''});
      if (this.hand) this.runTurn();
    } catch (e) {
      if (visit === this.visit) this.block(e.message || '无法读取牌局，请重试。');
    }
  },
  useOffline() {
    if (!this.visible || !(this.data.mode === 'guest' || this.owner === '' && this.data.mode === 'loading')) return;
    if (this.owner !== '') { this.resetTable(); this.owner = ''; }
    this.setData({...emptyTable,mode:'offline',status:'离线练习，不上传牌局。',stats:this.stats,lastSave:this.saveMessage,syncMessage:''});
    if (this.hand) this.runTurn();
  },
  block(message) {
    ++this.visit; this.invalidate();
    this.setData({...emptyTable,mode:'blocked',status:message,stats:emptyStats(),lastSave:'',syncMessage:''});
  },
  playable() {
    if (!this.visible) return false;
    if (this.data.mode === 'offline') return this.owner === '';
    if (this.data.mode !== 'online') return false;
    if (this.owner && service.currentTag() === this.owner) return true;
    this.block('账号已变更或登录已过期，请重新连接。'); return false;
  },
  pauseCoaches() {
    for (const row of Object.values(this.coaches)) if (row.pending) Object.assign(row, {pending:false,text:'点评已中断；云端记录可在已保存的回放中查看。'});
    this.openNote = 0;
  },
  onHide() {
    this.visible = false; ++this.visit; this.invalidate(); this.pauseCoaches();
    this.setData({...emptyTable,mode:'loading',stats:emptyStats(),lastSave:'',status:'正在核验账号…',syncMessage:''});
  },
  onUnload() { this.onHide(); wx.offNetworkStatusChange?.(this.networkChange); this.resetTable(); this.owner = null; },
  invalidate() {
    this.epoch++;
    clearTimeout(this.thinkTimer); clearTimeout(this.expiryTimer); clearInterval(this.clock);
  },
  checkpoint(hand,id) {
    if (!this.playable()) return false;
    if (!this.owner) return true; // Guest progress is memory-only, never migrated into an account.
    const tag = this.owner, visit = this.visit;
    try {
      Promise.resolve(live.write(tag,hand,id)).catch(e => {
        if (this.visit !== visit || this.owner !== tag) return;
        if (e.status && e.status < 500) this.block(e.message || '云端无法接受本次进度，请重新连接。');
        else this.setData({syncMessage:'进度已保存在本机，网络恢复后同步。'});
      });
      return true;
    } catch (e) { this.block(e.message || '进度未能保存，请重新连接。'); return false; }
  },
  toggleSettings() { this.setData({settingsOpen:!this.data.settingsOpen}); },
  leaveTable() {
    if (!this.data.active) return wx.switchTab({url:'/pages/analysis/index'});
    const hand = this.hand;
    wx.showModal({title:'停止本手？',content:'停止后不计成绩。若要稍后续局，请切换页面而非停止。',confirmText:'停止本手',
      success:({confirm}) => { if (confirm && this.hand === hand) this.stop({currentTarget:{dataset:{hand:hand.handId}}}); }});
  },
  changeStack(e) { if (!this.data.active) this.setData({stackIndex:Number(e.detail.value)}); },
  changeSeat(e) { if (!this.data.active) this.setData({seatIndex:Number(e.detail.value)}); },
  start() {
    if (!this.playable() || this.hand && !this.hand.result) return;
    if (this.archivePending && !this.record(this.hand)) return;
    this.beginHand();
  },
  beginHand() {
    this.invalidate();
    const selection = chooseSeat(modes[this.data.seatIndex], this.nextPos);
    this.nextPos = selection.next;
    this.hand = createHand({heroPos:selection.pos, stack:STACKS[this.data.stackIndex]});
    this.notes = {}; this.coaches = {}; this.openNote = 0;
    this.runTurn();
  },
  stop(e) {
    if (!this.playable() || !this.hand || this.hand.result || e.currentTarget.dataset.hand !== this.hand.handId) return;
    if (!this.checkpoint(null,this.hand.handId)) return;
    this.invalidate(); this.hand = null; this.cloudTurn = null; this.notes = {}; this.coaches = {};
    this.setData({...emptyTable,status:'已停止，本手不计入成绩。'});
  },
  earlyExit(e) {
    const h = this.hand;
    if (!this.playable() || !h || h.result || e.currentTarget.dataset.hand !== h.handId) return;
    resign(h);
    if (this.record(h)) this.beginHand(); else this.runTurn();
  },
  runTurn() {
    this.invalidate();
    const h = this.hand;
    if (!this.playable() || !h) return;
    if (h.result) { this.render(); return; }
    const seq = h.actions.length + 1, newTurn = h.turnSeq !== seq;
    if (newTurn) { h.turnSeq = seq; h.deadline = Date.now() + TURN_MS; h.pendingRequestId = null; }
    if (newTurn || this.owner && h.actor !== h.heroPos && !h.pendingRequestId) {
      if (this.owner && h.actor !== h.heroPos) h.pendingRequestId = uuid();
      if (!this.checkpoint(h,h.handId)) return;
    }
    const key = turnKey(this);
    this.render(); this.setData({sizeIndex:-1,betTotal:0});
    if (!this.withinDeadline(h,key)) return;
    this.clock = setInterval(() => this.withinDeadline(h,key),1000);
    this.armExpiry(h,key);
    if (h.actor !== h.heroPos) this.thinkTimer = setTimeout(() => { if (this.withinDeadline(h,key)) this.decide(h,key); }, 300);
  },
  current(h,key) { return this.playable() && this.hand === h && !h.result && turnKey(this) === key; },
  armExpiry(h,key) {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.withinDeadline(h,key), Math.max(0,h.deadline - Date.now()));
  },
  withinDeadline(h,key) {
    if (!this.current(h,key)) return false;
    const now = Date.now(), hero = h.actor === h.heroPos;
    if (now >= h.deadline && hero && !h.timeCardUsed) {
      h.timeCardUsed = true; h.deadline += CARD_MS; // Extend from the original deadline, not from foreground time.
      if (!this.checkpoint(h,h.handId)) return false;
      this.setData({timeCardUsed:true}); this.armExpiry(h,key);
    }
    if (now < h.deadline) { this.setData({seconds:Math.ceil((h.deadline-now)/1000)}); return true; }
    if (hero) act(h,h.actor,{action:limits(h).call ? 'fold' : 'check'},'玩家超时');
    else this.localMove(h,'30 秒超时');
    this.afterStep(h); return false;
  },
  localMove(h,reason) {
    const reply = localDecision(perspective(h));
    const step = act(h,h.actor,reply,`本地策略（${reason}）`);
    this.notes[step.seq] = reply.rationale;
  },
  async decide(h,key) {
    if (!this.owner) { this.localMove(h,'离线模式'); this.afterStep(h); return; }
    const requestId = h.pendingRequestId, seq = h.turnSeq;
    try {
      // Same page: reuse a pending/completed promise. Cold start: resend the persisted idempotency key.
      if (this.cloudTurn?.requestId !== requestId) this.cloudTurn = {requestId,reply:service.api('ai',
        {kind:'decision',prompt:prompt('decision',perspective(h)),handId:h.handId,seq,requestId},this.owner)};
      const reply = await this.cloudTurn.reply;
      if (!this.withinDeadline(h,key)) return;
      if (!reply || !Object.prototype.hasOwnProperty.call(verbs,reply.action)) throw Error('无效行动');
      const step = act(h,h.actor,reply,'云端模型',requestId);
      this.notes[step.seq] = reply.rationale || '本次模型未返回策略依据。';
    } catch (e) {
      if (!this.withinDeadline(h,key)) return;
      if (e.status === 401) return this.block('登录已失效，请重新连接。');
      // A different page/process may still own the original in-flight request. Poll the same key, never buy a second decision.
      if (e.code === 'AI_PENDING' || /用原请求编号重试/.test(e.message)) {
        this.cloudTurn = null;
        this.thinkTimer = setTimeout(() => { if (this.withinDeadline(h,key)) this.decide(h,key); },2000);
        return;
      }
      this.localMove(h,fallbackReason(e));
    }
    this.afterStep(h);
  },
  selectSize(e) {
    const h = this.hand;
    if (!h || h.actor !== h.heroPos || !this.withinDeadline(h,e.currentTarget.dataset.turn)) return;
    const index = Number(e.detail.value)-1, choice = sizes(h)[index];
    this.setData({sizeIndex:choice ? index : -1,betTotal:choice ? choice.amount : 0});
  },
  adjustBet(e) {
    const h = this.hand, {turn,pot,scale} = e.currentTarget.dataset;
    if (!h || h.actor !== h.heroPos || !this.withinDeadline(h,turn)) return;
    const {min,max,canRaise} = limits(h);
    if (!canRaise) return;
    let target;
    if (pot === 'all') target = max;
    else if (potKeys.includes(Number(pot))) target = h.highBet + h.pot*Number(pot);
    else if (scaleKeys[Number(scale)] !== undefined) target = (this.data.betTotal || Math.min(min,max))*scaleKeys[Number(scale)];
    else return;
    const amount = Math.min(max,Math.max(min,bb(target)));
    this.setData({betTotal:amount,sizeIndex:sizes(h).findIndex(s=>s.amount === amount)});
  },
  play(e) {
    const h = this.hand, {turn,action} = e.currentTarget.dataset;
    if (!h || h.actor !== h.heroPos || !this.withinDeadline(h,turn)) return;
    const ctx = perspective(h); let move = {action};
    if (action === 'size') {
      const amount = this.data.betTotal, {min,max,canRaise} = ctx.limits;
      if (!canRaise || !Number.isFinite(amount) || amount < Math.min(min,max) || amount > max) return;
      move = {action:amount === max ? 'allin' : h.highBet ? 'raise' : 'bet',amount};
    } else if (!(ctx.limits.call ? ['fold','call'] : ['check']).includes(action)) return;
    const requestId = this.owner ? uuid() : null, step = act(h,h.heroPos,move,'玩家',requestId);
    this.coaches[step.seq] = {seq:step.seq,label:`${streets[step.street]} · ${actionText(step)}`,text:'独立教练点评中…',pending:true};
    this.afterStep(h);
    if (this.playable()) this.coach(h,ctx,step);
  },
  async coach(h,ctx,step) {
    // Capture the row, not the turn. A coach may finish after several actions or settlement.
    const row = this.coaches[step.seq];
    let text;
    try {
      if (!this.owner) throw Error('当前为离线模式');
      const reply = await service.api('ai',{kind:'coach',prompt:prompt('coach',ctx,step),handId:h.handId,seq:step.seq,requestId:step.requestId},this.owner);
      if (!reply || !reply.comment) throw Error('无点评');
      text = `云端教练 · ${reply.comment}${reply.rationale ? ' '+reply.rationale : ''}`;
    } catch (err) {
      const local = localDecision(ctx);
      text = `本地点评（${fallbackReason(err)}）· 参考行动：${actionText(legalAction(local,ctx.limits,ctx.highBet))}。${local.rationale}`;
    }
    if (this.hand === h && row.pending && this.coaches[step.seq] === row && this.playable()) {
      Object.assign(row,{text,pending:false}); this.render();
    }
  },
  afterStep(h) { if (h.result) this.record(h); this.runTurn(); },
  record(h) {
    if (!this.playable()) return false;
    const hand = h.result, tag = this.owner;
    if (tag) {
      this.archivePending = true;
      // Synchronous, durable, account-scoped outbox before removing/replacing the last playable snapshot.
      try { service.enqueueHand(tag,hand); }
      catch (e) { this.setData({lastSave:`本手尚未归档：${e.message}。请重试。`}); return false; }
      if (!this.checkpoint(null,h.handId)) return false;
    }
    this.archivePending = false;
    const prev = this.stats, hands = prev.hands+1, wins = prev.wins + Number(hand.winners.includes(h.heroPos));
    this.stats = {hands,wins,net:bb(prev.net+hand.net),rate:Math.round(100*wins/hands)+'%'};
    this.setData({stats:this.stats});
    this.saveId = hand.handId;
    const status = msg => {
      if (this.owner !== tag || this.saveId !== hand.handId) return;
      this.saveMessage = `最近一手：${signed(hand.net)} BB · ${msg}`;
      if (this.playable()) this.setData({lastSave:this.saveMessage});
    };
    if (tag) { status('已加入保存队列'); this.saveHand(hand,tag).then(status); }
    else status('离线练习，不上传');
    return true;
  },
  async saveHand(hand,tag) {
    try { const r = await service.api('save',{hand},tag); return r?.saved === true ? '已保存' : '待同步'; }
    catch (e) { return `待同步 · ${e.message || '历史服务不可用'}`; }
  },
  toggle(e) {
    if (!this.playable() || !this.hand || e.currentTarget.dataset.hand !== this.hand.handId) return;
    const seq = Number(e.currentTarget.dataset.seq);
    this.openNote = this.openNote === seq ? 0 : seq;
    this.render();
  },
  render() {
    const h = this.hand, r = h.result, hero = h.seats.find(s => s.pos === h.heroPos), mine = h.actor === h.heroPos;
    const seatSlot = p => (POS.indexOf(p)-POS.indexOf(h.heroPos)+6)%6;
    const table = h.seats.map(s => ({ slot:seatSlot(s.pos), label:seatNames[seatSlot(s.pos)], badge:({sb:'小盲',bb:'大盲',btn:'庄位'})[s.pos] || '',
      pos:s.pos, name:s.pos.toUpperCase()+(s === hero ? ' · 你' : ''),stack:s.stack, paid:s.contributed,
      mark:s.folded ? '弃牌' : s.allIn ? '全下' : '', cards:r || s === hero ? cardText(s.holeCards) : '暗牌',
      strength:r ? abBestHandFrom7(s.holeCards,h.board).desc : '', payout:r ? r.payouts[s.pos] || 0 : 0,
      winner:!!r && r.winners.includes(s.pos),actor:s.pos === h.actor }));
    const rows = h.actions.map(a => ({ seq:a.seq, text:`${streets[a.street]} · ${a.pos.toUpperCase()} ${actionText(a)}`, source:a.source,
      hasNote:!!this.notes[a.seq], note:this.openNote === a.seq ? this.notes[a.seq] : '' }));
    const choices = mine ? sizes(h) : [];
    this.setData({ active:!r,hasHand:true,settled:!!r,handId:h.handId,turn:turnKey(this),table,rows,coachRows:Object.values(this.coaches),
      board:cardText(h.board)||'尚无公共牌',street:streets[h.street],pot:h.pot,mine,timeCardUsed:h.timeCardUsed,archivePending:this.archivePending,call:mine ? limits(h).call : 0,
      community:h.board.map(c=>({text:cardText([c]),red:c[1]==='h'||c[1]==='d'})),raiseLabel:h.highBet ? '加注' : '下注',
      sizeChoices:choices, sizeMenu:['选择本街总额', ...choices.map(s => s.label)], publicLine:mine ? sinceHero(h) : '',
      status:r ? '本手已结算' : mine ? '轮到你行动' : `${hero.folded ? '你已弃牌，旁观中。' : ''}${h.actor.toUpperCase()} 思考中…`,
      result:r ? `${r.reason === 'showdown' ? '摊牌' : r.reason} · ${r.winners.join('、').toUpperCase()} 胜 · 你的净收益 ${signed(r.net)} BB` : '',
      potLines:r ? r.pots.map((p,i) => p.refund ? `${p.refund.toUpperCase()} 未被跟注，退回 ${p.amount} BB` : `${i ? '边池 '+i : '主池'} ${p.amount} BB · 有资格：${p.eligible.join('、').toUpperCase()}`) : [] });
  }
});
