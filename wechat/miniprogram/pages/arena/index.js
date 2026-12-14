const service = require('../../lib/service');
const { POS, STACKS, bb, uuid, limits, sizes } = require('../../lib/table');
// Do not load the dealer or policy on the online path.
const practice = () => require('../../lib/arena');
const policy = () => require('../../lib/arena-policy');
const TURN_MS = 30000, CARD_MS = 60000;
const emptyStats = () => ({hands:0,wins:0,net:0,rate:'—'});
const emptyTable = {active:false,hasHand:false,settled:false,handId:'',turn:'',table:[],rows:[],coachRows:[],result:'',replayUrl:'',potLines:[],mine:false,publicLine:'',seconds:0,
  pot:0,street:'',community:[],betTotal:0,raiseLabel:'下注',settingsOpen:false,sizeChoices:[],sizeMenu:[],sizeIndex:-1,call:0,timeCardUsed:false,busy:false,polling:false};
const modes = ['random','sequential', ...POS];
const streets = {preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌'};
const verbs = {fold:'弃牌', check:'过牌', call:'跟注', raise:'加注到', bet:'下注到', allin:'全下到'};
const cardText = cards => cards.map(c => c[0] + ({s:'♠',h:'♥',d:'♦',c:'♣'})[c[1]]).join('  ');
const previewSeats = POS.map((pos,slot) => ({pos,slot}));
const blindBadges = {sb:'小盲',bb:'大盲'};
const potKeys = [0.3,0.5,0.7,1,'all'];
const scaleKeys = [1/3,0.5,2,3];
const actionText = a => verbs[a.action] + (a.amount ? ` ${a.amount} BB` : '');
const signed = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}`;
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

Page({
  data: { stacks: STACKS, stackIndex: 1, seatsMenu: ['随机','顺序轮转',...POS.map(p => p.toUpperCase())], seatIndex: 0,
    ...emptyTable, previewSeats, potKeys, quickGuard:false, mode:'loading', status:'正在核验账号…', stats:emptyStats(), lastSave:'' },
  onLoad() {
    this.visible = false; this.visit = 0; this.epoch = 0; this.resetOwner(null);
    this.networkChange = ({isConnected}) => {
      this.disconnected = !isConnected;
      if (!this.visible || this.data.mode === 'offline') return;
      if (isConnected) this.connect();
      else if (this.owner || service.currentTag() || service.hasSession?.()) this.block('网络已断开，在线牌局已暂停。重连后从云端继续。');
    };
    wx.onNetworkStatusChange?.(this.networkChange);
  },
  resetOwner(owner) {
    this.owner = owner; this.hand = null; this.version = ''; this.nextPos = null;
    this.notes = {}; this.coaches = []; this.openNote = 0;
    this.stats = emptyStats(); this.lastId = null; this.lastSave = '';
  },
  clearTimers() { ++this.epoch; clearTimeout(this.thinkTimer); clearInterval(this.clock); },
  conceal(mode,status) {
    ++this.visit; this.connecting = null; this.clearTimers();
    if (this.owner !== '') this.hand = null;
    this.setData({...emptyTable,mode,status,stats:emptyStats(),lastSave:''});
  },
  block(message) { this.conceal('blocked',message); },
  onShow() { this.visible = true; return this.connect(true); },
  onHide() {
    this.visible = false;
    clearTimeout(this.quickGuardTimer); this.setData({quickGuard:false});
    this.conceal('loading','正在核验账号…');
  },
  onUnload() { this.onHide(); wx.offNetworkStatusChange?.(this.networkChange); this.resetOwner(null); },
  connect(activeOnly = false) {
    if (!this.visible || this.connecting) return this.connecting;
    return this.beginConnection(activeOnly === true);
  },
  beginConnection(activeOnly) {
    this.conceal('loading','正在核验账号…');
    const visit = this.visit;
    this.connecting = Promise.resolve().then(() => {
      if (visit === this.visit) return this.loadTable(visit,activeOnly);
    }).finally(() => { if (visit === this.visit) this.connecting = null; });
    return this.connecting;
  },
  async loadTable(visit,activeOnly) {
    let tag;
    try {
      if (!service.ready()) throw Error('尚未配置微信云开发。');
      tag = await service.session(true);
      if (!tag) throw Error('请先登录。');
    } catch (e) {
      if (visit !== this.visit) return;
      if (this.owner || service.currentTag() || service.hasSession?.()) return this.block(`${e.message} 请重新连接在线牌桌。`);
      this.setData({mode:'guest',status:'可登录后对战，或选择离线练习（不计战绩）。'});
      if (this.owner === '') this.useOffline();
      return;
    }
    if (visit !== this.visit) return;
    if (tag !== this.owner) this.resetOwner(tag);
    try {
      // A hidden page may still have a command executing. Never read an older baseline ahead of it.
      if (this.pending?.tag === tag) await this.pending.work.catch(() => {});
      if (visit !== this.visit || !this.checkOwner(tag)) return;
      if (this.disconnected) throw Error('网络已断开，请重连。');
      const view = await service.api('table-get',activeOnly ? {activeOnly:true} : {},tag);
      if (visit !== this.visit || !this.checkOwner(tag)) return;
      this.setData({mode:'online'}); this.accept(view);
      if (activeOnly && view.hand === null && view.version) await this.start();
    } catch (e) { if (visit === this.visit) this.block(e.message || '无法读取云端牌局，请重连。'); }
  },
  useOffline() {
    if (!this.visible || this.data.mode !== 'guest' || service.currentTag() || service.hasSession?.()) return;
    if (this.owner !== '') this.resetOwner('');
    this.setData({...emptyTable,mode:'offline',status:'离线练习，仅本次有效，不计战绩。',stats:this.stats,lastSave:this.lastSave});
    if (this.hand?.result) this.start();
    else if (this.hand) this.runTurn();
  },
  checkOwner(tag) {
    if (service.currentTag() === tag) return true;
    this.block('账号已变更，请重新连接。'); return false;
  },
  playable() {
    return this.visible && ['offline','online'].includes(this.data.mode) && this.checkOwner(this.owner) && !this.data.busy;
  },
  async command(route,input,status) {
    const quick = route === 'table-quick-fold', polling = route === 'table-next';
    if (!this.visible || this.data.mode !== 'online' || !this.checkOwner(this.owner) ||
        (this.data.busy && !(quick && this.data.polling))) return false;
    const visit = this.visit, tag = this.owner, pending = {tag};
    this.pending = pending;
    const current = () => this.pending === pending && visit === this.visit && this.checkOwner(tag);
    const send = version => service.api(route,{...input,version,requestId:uuid()},tag);
    this.clearTimers(); this.setData({busy:true,polling,status});
    let submitted = true;
    try {
      pending.work = send(this.version);
      if (quick) pending.work = pending.work.catch(async e => {
        if (e.status !== 409 || !current()) throw e;
        const latest = await service.api('table-get',{},tag);
        if (current() && latest.hand?.handId === input.handId && !latest.hand.result) return send(latest.version);
        submitted = false; return latest;
      });
      const view = await pending.work;
      if (!current()) return false;
      const unchangedPoll = polling && view.version === this.version;
      this.accept(view,unchangedPoll); return submitted;
    } catch (e) {
      if (current()) {
        // An entry read may itself be awaiting this command. Replace that connection;
        // never join its promise or replay the intent against a newer version.
        if (e.status === 409) await this.beginConnection(false);
        else this.block(`${e.message || '云端未确认操作'} 请重连确认牌局。`);
      }
      return false;
    } finally { if (this.pending === pending) this.pending = null; }
  },
  accept({version,hand},unchangedPoll = false) {
    if (version == null || hand === undefined) throw Error('云端牌桌响应不完整。');
    this.version = version; this.hand = hand; this.openNote = 0;
    this.setData({busy:false,polling:false,stats:this.stats,lastSave:this.lastSave});
    if (!hand) { this.setData({...emptyTable,status:'选择筹码和位置，开始一手。'}); return; }
    this.runTurn(unchangedPoll);
  },
  toggleSettings() { this.setData({settingsOpen:!this.data.settingsOpen}); },
  leaveTable() {
    if (!this.data.active) return wx.switchTab({url:'/pages/analysis/index'});
    this.stop({currentTarget:{dataset:{hand:this.hand.handId}}});
  },
  changeStack(e) { if (!this.data.active && !this.data.busy) this.setData({stackIndex:Number(e.detail.value)}); },
  changeSeat(e) { if (!this.data.active && !this.data.busy) this.setData({seatIndex:Number(e.detail.value)}); },
  start() {
    if (!this.playable() || this.hand && !this.hand.result) return;
    const stack = STACKS[this.data.stackIndex], seatMode = modes[this.data.seatIndex];
    if (this.owner) return this.command('table-start',{stack,seatMode},'正在云端开桌…');
    const pick = practice().chooseSeat(seatMode,this.nextPos);
    this.nextPos = pick.next; this.hand = practice().createHand({heroPos:pick.pos,stack});
    this.notes = {}; this.coaches = []; this.openNote = 0; this.runTurn();
  },
  canEnd(e) { return this.playable() && this.hand && !this.hand.result && this.hand.handId === e.currentTarget.dataset.hand; },
  stop(e) {
    if (!this.canEnd(e)) return;
    const h = this.hand, visit = this.visit;
    this.clearTimers(); this.setData({busy:true});
    const finish = confirm => {
      if (visit !== this.visit || this.hand !== h || !this.checkOwner(this.owner)) return;
      this.setData({busy:false});
      if (confirm) this.endHand(false); else this.runTurn();
    };
    wx.showModal({title:'结算并停止本手？',content:this.owner ? '将按当前牌力提前结算，结果计入战绩。仅离开页面可稍后续局。' : '离线练习将提前结算，不计入账号战绩。',
      confirmText:'结算停止',success:r=>finish(r.confirm),fail:()=>finish(false)});
  },
  async quickFold(e) {
    const handId = e.currentTarget.dataset.hand, visit = this.visit;
    if (!this.hand || this.hand.handId !== handId || this.hand.result || this.data.quickGuard ||
        !this.visible || (this.data.busy && !this.data.polling)) return;
    // A second touch can land on the newly dealt hand at the same screen coordinates.
    this.setData({quickGuard:true});
    this.quickGuardTimer = setTimeout(() => this.setData({quickGuard:false}),450);
    if (this.owner) {
      const ok = await this.command('table-quick-fold',{handId},'正在云端结算本手…');
      if (!ok || this.visit !== visit || this.hand?.handId !== handId || this.hand.result?.reason !== '快捷弃牌并开始下一局') return;
    } else {
      if (!this.playable()) return;
      practice().quickFold(this.hand); this.runTurn();
    }
    return this.start();
  },
  earlyExit(e) { if (this.canEnd(e)) return this.endHand(true); },
  async endHand(next) {
    const visit = this.visit, handId = this.hand.handId;
    if (this.owner) {
      if (!await this.command('table-end',{handId},'正在云端结算…') || this.visit !== visit) return;
    } else { practice().resign(this.hand); this.runTurn(); }
    if (next) return this.start();
  },
  runTurn(unchangedPoll = false) {
    this.clearTimers();
    const h = this.hand, epoch = this.epoch;
    if (!this.playable() || !h) return;
    if (h.result) { this.record(h); this.render(); return; }
    if (!this.owner && h.turnSeq !== h.actions.length+1) {
      h.turnSeq = h.actions.length+1; h.deadline = Date.now()+TURN_MS;
    }
    this.render();
    // If the device clock runs ahead, the server can reject an early timeout with an unchanged view.
    if (unchangedPoll && Date.now() >= h.deadline) {
      this.clock = setInterval(() => this.tick(epoch),2000); return;
    }
    if (!this.tick(epoch)) return;
    this.clock = setInterval(() => this.tick(epoch),500);
    if (h.actor !== h.heroPos) this.thinkTimer = setTimeout(() => { if (this.tick(epoch)) this.advance(); },300);
  },
  tick(epoch) {
    if (epoch !== this.epoch || !this.playable() || !this.hand || this.hand.result) return false;
    const h = this.hand, now = Date.now();
    if (!this.owner && now >= h.deadline && h.actor === h.heroPos && !h.timeCardUsed) {
      h.timeCardUsed = true; h.deadline += CARD_MS; this.setData({timeCardUsed:true});
    }
    this.setData({seconds:Math.max(0,Math.ceil((h.deadline-now)/1000))});
    if (now < h.deadline) return true;
    this.advance(); return false;
  },
  advance() {
    const h = this.hand;
    if (this.owner) return this.command('table-next',{handId:h.handId},h.actor === h.heroPos ? '云端正在核对行动时限…' : '对手行动中…');
    if (h.actor === h.heroPos) practice().act(h,h.actor,{action:limits(h).call ? 'fold' : 'check'},'玩家超时');
    else {
      const reply = policy().localDecision(practice().perspective(h));
      const step = practice().act(h,h.actor,reply,'本地策略（离线模式）');
      this.notes[step.seq] = reply.rationale;
    }
    this.runTurn();
  },
  heroTurn(turn) { return this.hand && this.hand.actor === this.hand.heroPos && turn === this.data.turn && this.tick(this.epoch); },
  selectSize(e) {
    if (!this.heroTurn(e.currentTarget.dataset.turn)) return;
    const index = Number(e.detail.value)-1, choice = sizes(this.hand)[index];
    this.setData({sizeIndex:choice ? index : -1,betTotal:choice ? choice.amount : 0});
  },
  adjustBet(e) {
    const h = this.hand, {turn,pot,scale} = e.currentTarget.dataset;
    if (!this.heroTurn(turn)) return;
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
    if (!this.heroTurn(turn)) return;
    const {call,min,max,canRaise} = limits(h);
    let move = {action,amount:action === 'call' ? call : 0};
    if (action === 'size') {
      const amount = this.data.betTotal;
      if (!canRaise || !Number.isFinite(amount) || amount < Math.min(min,max) || amount > max) return;
      move = {action:amount === max ? 'allin' : h.highBet ? 'raise' : 'bet',amount};
    } else if (!(call ? ['fold','call'] : ['check']).includes(action)) return;
    if (this.owner) return this.command('table-act',{handId:h.handId,...move},'正在提交行动…');
    const ctx = practice().perspective(h), advice = policy().localDecision(ctx);
    const step = practice().act(h,h.heroPos,move,'玩家');
    this.coaches.push({seq:step.seq,label:`${streets[step.street]} · ${actionText(step)}`,
      text:`本地点评（离线模式）· 参考行动：${actionText(practice().legalAction(advice,ctx.limits,ctx.highBet))}。${advice.rationale}`});
    this.runTurn();
  },
  record(h) {
    if (this.lastId === h.handId) return;
    this.lastId = h.handId;
    const r = h.result, hands = this.stats.hands+1, wins = this.stats.wins+Number(r.winners.includes(h.heroPos));
    this.stats = {hands,wins,net:bb(this.stats.net+r.net),rate:Math.round(100*wins/hands)+'%'};
    this.lastSave = `最近一手：${signed(r.net)} BB · ${this.owner ? '云端已结算' : '离线练习，不计战绩'}`;
    this.setData({stats:this.stats,lastSave:this.lastSave});
  },
  toggle(e) {
    if (!this.playable() || !this.hand?.result || e.currentTarget.dataset.hand !== this.hand.handId) return;
    const seq = Number(e.currentTarget.dataset.seq);
    this.openNote = this.openNote === seq ? 0 : seq; this.render();
  },
  render() {
    const h = this.hand, r = h.result, hero = h.seats.find(s => s.pos === h.heroPos), mine = !r && h.actor === h.heroPos;
    const lastAction = h.actions[h.actions.length - 1];
    const checkedPos = !r && lastAction?.action === 'check' ? lastAction.pos : null;
    const seatSlot = p => (POS.indexOf(p)-POS.indexOf(h.heroPos)+6)%6;
    const table = h.seats.map(s => {
      const show = s === hero || (!this.owner && r);
      return {slot:seatSlot(s.pos),badge:blindBadges[s.pos] || '',checked:s.pos === checkedPos,
        pos:s.pos,name:s.pos.toUpperCase()+(s === hero ? ' · 你' : ''),stack:s.stack,paid:s.contributed,
        mark:s.folded ? '弃牌' : s.allIn ? '全下' : '',cards:show ? cardText(s.holeCards) : '',
        strength:!this.owner && r ? require('../../lib/cards').abBestHandFrom7(s.holeCards,h.board).desc : '',
        payout:r ? r.payouts[s.pos] || 0 : 0,winner:!!r && r.winners.includes(s.pos),actor:s.pos === h.actor};
    });
    const rows = h.actions.map(a => {
      const note = r && (this.owner ? a.rationale : this.notes[a.seq]);
      return {seq:a.seq,text:`${streets[a.street]} · ${a.pos.toUpperCase()} ${actionText(a)}`,source:a.source,hasNote:!!note,note:this.openNote === a.seq ? note : ''};
    });
    const choices = mine ? sizes(h) : [];
    // Restarting the clock (for example after a cancelled dialog) is not a new decision.
    const sameHeroTurn = mine && this.data.mine && this.data.handId === h.handId && this.data.rows.length === rows.length;
    let sizing = {};
    if (!sameHeroTurn) {
      const sizeIndex = mine && h.street === 'preflop' ? choices.findIndex(s => s.amount === 2.5) : -1;
      sizing = {sizeIndex,betTotal:choices[sizeIndex]?.amount || 0};
    }
    this.setData({active:!r,hasHand:true,settled:!!r,handId:h.handId,turn:`${h.handId}/${this.epoch}`,table,rows,coachRows:this.coaches,
      street:streets[h.street],pot:h.pot,mine,timeCardUsed:h.timeCardUsed,call:mine ? limits(h).call : 0,seconds:0,
      community:h.board.map(c=>({text:cardText([c]),red:c[1]==='h'||c[1]==='d'})),raiseLabel:h.highBet ? '加注' : '下注',
      ...sizing,sizeChoices:choices,sizeMenu:['选择本街总额', ...choices.map(s => s.label)],publicLine:mine ? sinceHero(h) : '',
      status:r ? '本手已结束，可开下一手' : mine ? '轮到你行动' : `${hero.folded ? '你已弃牌，旁观中。' : ''}${blindBadges[h.actor] || '对手'}${this.owner ? '行动中' : '思考中'}…`,
      replayUrl:r && this.owner ? `/review/pages/replay/index?handId=${encodeURIComponent(h.handId)}&step=${rows.length+1}` : '',
      result:r ? `${r.reason === 'showdown' ? '摊牌' : r.reason} · ${r.winners.join('、').toUpperCase()} 胜 · 你的净收益 ${signed(r.net)} BB` : '',
      potLines:r ? r.pots.map((p,i) => p.refund ? `${p.refund.toUpperCase()} 未被跟注，退回 ${p.amount} BB` : `${i ? '边池 '+i : '主池'} ${p.amount} BB · 有资格：${p.eligible.join('、').toUpperCase()}`) : []});
  }
});
