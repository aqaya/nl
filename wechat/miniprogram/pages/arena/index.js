const { api } = require('../../lib/service');
const { abBestHandFrom7 } = require('../../lib/cards');
const { POS, STACKS, bb, uuid, chooseSeat, createHand, limits, legalAction, sizes, act, resign, perspective } = require('../../lib/arena');
const { localDecision } = require('../../lib/arena-policy');

const modes = ['random','sequential', ...POS];
const streets = {preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌'};
const verbs = {fold:'弃牌', check:'过牌', call:'跟注', raise:'加注到', bet:'下注到', allin:'全下到'};
const cardText = cards => cards.map(c => c[0] + ({s:'♠',h:'♥',d:'♦',c:'♣'})[c[1]]).join('  ');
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
    active:false, hasHand:false, settled:false, status:'选择筹码和位置，开始一手。', stats:{hands:0,wins:0,net:0,rate:'—'}, lastSave:'' },
  onLoad() { this.visible = false; this.epoch = 0; this.notes = {}; this.coaches = {}; },
  onShow() {
    if (this.visible) return;
    this.visible = true;
    if (this.hand) this.runTurn();
    if (this.saveMessage) this.setData({ lastSave:this.saveMessage });
  },
  onHide() {
    this.visible = false;
    this.invalidate();
    for (const row of Object.values(this.coaches)) if (row.pending) Object.assign(row, { pending:false, text:'已离开牌桌；云端记录可在已保存的回放中查看。' });
    this.openNote = 0;
  },
  onUnload() { this.onHide(); this.hand = null; this.saveId = null; },
  invalidate() {
    this.epoch++;
    clearTimeout(this.thinkTimer);
    clearInterval(this.clock);
  },
  changeStack(e) { if (!this.data.active) this.setData({stackIndex:Number(e.detail.value)}); },
  changeSeat(e) { if (!this.data.active) this.setData({seatIndex:Number(e.detail.value)}); },
  start() {
    if (!this.visible || this.hand && !this.hand.result) return;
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
    if (!this.visible || !this.hand || this.hand.result || e.currentTarget.dataset.hand !== this.hand.handId) return;
    this.invalidate(); this.hand = null; this.notes = {}; this.coaches = {};
    this.setData({hasHand:false, active:false, settled:false, rows:[], coachRows:[], table:[], result:'', status:'已停止，本手不计入成绩。'});
  },
  earlyExit(e) {
    const h = this.hand;
    if (!this.visible || !h || h.result || e.currentTarget.dataset.hand !== h.handId) return;
    resign(h);
    this.record(h);
    this.beginHand();
  },
  runTurn() {
    this.invalidate();
    if (!this.visible || !this.hand) return;
    this.render();
    const h = this.hand;
    if (h.result) return;
    const key = turnKey(this), started = Date.now();
    this.setData({seconds:0, sizeIndex:-1});
    this.clock = setInterval(() => {
      if (this.current(h,key)) this.setData({seconds:Math.floor((Date.now()-started)/1000)});
    }, 1000);
    if (h.actor !== h.heroPos) this.thinkTimer = setTimeout(() => { if (this.current(h,key)) this.decide(h,key); }, 300);
  },
  current(h,key) { return this.visible && this.hand === h && !h.result && turnKey(this) === key; },
  async decide(h,key) {
    const pos = h.actor, ctx = perspective(h), seq = h.actions.length+1;
    // Resuming the same turn must reuse its pending or completed paid request.
    if (this.cloudTurn?.hand !== h || this.cloudTurn.seq !== seq) {
      const requestId = uuid();
      this.cloudTurn = {hand:h,seq,requestId,reply:api('ai',{kind:'decision',prompt:prompt('decision',ctx),handId:h.handId,seq,requestId})};
    }
    const {requestId} = this.cloudTurn;
    let reply, source = '云端模型';
    try {
      reply = await this.cloudTurn.reply;
      if (!reply || !Object.prototype.hasOwnProperty.call(verbs,reply.action)) throw Error('无效行动');
    } catch (err) {
      if (!this.current(h,key)) return;
      source = `本地策略（${fallbackReason(err)}）`; reply = localDecision(ctx);
    }
    if (!this.current(h,key)) return;
    const step = act(h,pos,reply,source,source === '云端模型' ? requestId : null);
    this.notes[step.seq] = reply.rationale || '本次模型未返回策略依据。';
    this.afterStep(h);
  },
  selectSize(e) {
    const h = this.hand;
    if (h && this.current(h,e.currentTarget.dataset.turn) && h.actor === h.heroPos) this.setData({ sizeIndex:Number(e.detail.value) - 1 });
  },
  play(e) {
    const h = this.hand, {turn,action} = e.currentTarget.dataset;
    if (!h || !this.current(h,turn) || h.actor !== h.heroPos) return;
    const ctx = perspective(h); let move = {action};
    if (action === 'size') {
      const choice = sizes(h)[this.data.sizeIndex];
      if (!choice) return;
      move = {action:choice.amount === ctx.limits.max ? 'allin' : h.highBet ? 'raise' : 'bet',amount:choice.amount};
    } else if (!(ctx.limits.call ? ['fold','call'] : ['check']).includes(action)) return;
    const requestId = uuid(), step = act(h,h.heroPos,move,'玩家',requestId);
    this.coaches[step.seq] = {seq:step.seq,label:`${streets[step.street]} · ${actionText(step)}`,text:'独立教练点评中…',pending:true};
    this.coach(h,ctx,step);
    this.afterStep(h);
  },
  async coach(h,ctx,step) {
    // Capture the row, not the turn. A coach may finish after several actions or settlement.
    const row = this.coaches[step.seq];
    let text;
    try {
      const reply = await api('ai',{kind:'coach',prompt:prompt('coach',ctx,step),handId:h.handId,seq:step.seq,requestId:step.requestId});
      if (!reply || !reply.comment) throw Error('无点评');
      text = `云端教练 · ${reply.comment}${reply.rationale ? ' '+reply.rationale : ''}`;
    } catch (err) {
      const local = localDecision(ctx);
      text = `本地点评（${fallbackReason(err)}）· 参考行动：${actionText(legalAction(local,ctx.limits,ctx.highBet))}。${local.rationale}`;
    }
    if (this.visible && this.hand === h && row.pending && this.coaches[step.seq] === row) {
      Object.assign(row,{text,pending:false}); this.render();
    }
  },
  afterStep(h) { if (h.result) this.record(h); this.runTurn(); },
  record(h) {
    const hand = h.result, prev = this.data.stats, hands = prev.hands+1, wins = prev.wins + Number(hand.winners.includes(h.heroPos));
    this.setData({stats:{hands,wins,net:bb(prev.net+hand.net),rate:Math.round(100*wins/hands)+'%'}});
    this.saveId = hand.handId;
    const status = msg => {
      if (this.saveId !== hand.handId) return;
      this.saveMessage = `最近一手：${signed(hand.net)} BB · ${msg}`;
      if (this.visible) this.setData({lastSave:this.saveMessage});
    };
    status('保存中…');
    this.saveHand(hand).then(status);
  },
  async saveHand(hand) {
    try { const r = await api('save',{hand}); return r && r.saved === true ? '已保存' : '未保存，历史服务不可用'; }
    catch (e) { return `未保存 · ${e.message || '历史服务不可用'}`; }
  },
  toggle(e) {
    if (!this.hand || e.currentTarget.dataset.hand !== this.hand.handId) return;
    const seq = Number(e.currentTarget.dataset.seq);
    this.openNote = this.openNote === seq ? 0 : seq;
    this.render();
  },
  render() {
    const h = this.hand, r = h.result, hero = h.seats.find(s => s.pos === h.heroPos), mine = h.actor === h.heroPos;
    const table = h.seats.map(s => ({ pos:s.pos, name:s.pos.toUpperCase()+(s === hero ? ' · 你' : ''),stack:s.stack, paid:s.contributed,
      mark:s.folded ? '弃牌' : s.allIn ? '全下' : '', cards:r || s === hero ? cardText(s.holeCards) : '暗牌',
      strength:r ? abBestHandFrom7(s.holeCards,h.board).desc : '', payout:r ? r.payouts[s.pos] || 0 : 0,
      winner:!!r && r.winners.includes(s.pos),actor:s.pos === h.actor }));
    const rows = h.actions.map(a => ({ seq:a.seq, text:`${streets[a.street]} · ${a.pos.toUpperCase()} ${actionText(a)}`, source:a.source,
      hasNote:!!this.notes[a.seq], note:this.openNote === a.seq ? this.notes[a.seq] : '' }));
    const choices = mine ? sizes(h) : [];
    this.setData({ active:!r,hasHand:true,settled:!!r,handId:h.handId,turn:turnKey(this),table,rows,coachRows:Object.values(this.coaches),
      board:cardText(h.board)||'尚无公共牌',street:streets[h.street],pot:h.pot,mine,call:mine ? limits(h).call : 0,
      sizeChoices:choices, sizeMenu:['选择本街总额', ...choices.map(s => s.label)], publicLine:mine ? sinceHero(h) : '',
      status:r ? '本手已结算' : mine ? '轮到你行动' : `${hero.folded ? '你已弃牌，旁观中。' : ''}${h.actor.toUpperCase()} 思考中…`,
      result:r ? `${r.reason === 'showdown' ? '摊牌' : r.reason} · ${r.winners.join('、').toUpperCase()} 胜 · 你的净收益 ${signed(r.net)} BB` : '',
      potLines:r ? r.pots.map((p,i) => p.refund ? `${p.refund.toUpperCase()} 未被跟注，退回 ${p.amount} BB` : `${i ? '边池 '+i : '主池'} ${p.amount} BB · 有资格：${p.eligible.join('、').toUpperCase()}`) : [] });
  }
});
