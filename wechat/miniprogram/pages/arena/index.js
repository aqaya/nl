const service = require('../../lib/service');
const { POS, STACKS, bb, uuid, limits, sizes } = require('../../lib/table');
// Do not load the dealer or policy on the online path.
const practice = () => require('../../lib/arena');
const policy = () => require('../../lib/arena-policy');
const TURN_MS = 30000, CARD_MS = 60000, RESUME_IDLE_MS = 300000, OUTCOME_MS = 1800;
const emptyStats = () => ({hands:0,wins:0,net:0,rate:'—'});
const emptyTable = {active:false,hasHand:false,settled:false,autoNext:false,handId:'',turn:'',table:[],rows:[],coachRows:[],result:'',replayUrl:'',potLines:[],mine:false,publicLine:'',seconds:0,
  pot:0,street:'',community:[],betTotal:0,raiseLabel:'下注',settingsOpen:false,sizeChoices:[],sizeMenu:[],sizeIndex:-1,call:0,timeCardUsed:false,busy:false,polling:false};
const modes = ['random','sequential', ...POS];
const streets = {preflop:'翻牌前', flop:'翻牌', turn:'转牌', river:'河牌'};
const verbs = {fold:'弃牌', check:'过牌', call:'跟注', raise:'加注到', bet:'下注到', allin:'全下到'};
const { cardFace } = require('../../lib/suit-text');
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
    ...emptyTable, previewSeats, potKeys, quickGuard:false, mode:'loading', status:'正在连接牌桌…', stats:emptyStats(), lastSave:'' },
  onLoad() {
    this.visible = false; this.visit = 0; this.epoch = 0; this.resetOwner(null);
    this.networkChange = ({isConnected}) => {
      this.disconnected = !isConnected;
      if (!this.visible || this.data.mode === 'offline') return;
      if (isConnected) this.connect();
      else if (this.owner || service.currentTag() || service.hasSession?.()) this.block('网络已断开。请重新连接以继续对战。');
    };
    wx.onNetworkStatusChange?.(this.networkChange);
  },
  resetOwner(owner) {
    this.owner = owner; this.hand = null; this.version = ''; this.nextPos = null;
    this.notes = {}; this.coaches = []; this.openNote = 0;
    this.stats = emptyStats(); this.lastId = null; this.lastSave = '';
  },
  clearTimers() { ++this.epoch; clearTimeout(this.nextTimer); clearTimeout(this.thinkTimer); clearInterval(this.clock); },
  conceal(mode,status) {
    ++this.visit; this.connecting = null; this.clearTimers();
    if (this.owner !== '') this.hand = null;
    this.setData({...emptyTable,mode,status,stats:emptyStats(),lastSave:''});
  },
  block(message) { this.conceal('blocked',message); },
  onShow() { this.visible = true; return this.connect(); },
  onHide() {
    this.visible = false;
    clearTimeout(this.quickGuardTimer); this.setData({quickGuard:false});
    this.conceal('loading','正在连接牌桌…');
  },
  onUnload() { this.onHide(); wx.offNetworkStatusChange?.(this.networkChange); this.resetOwner(null); },
  connect() {
    if (!this.visible || this.connecting) return this.connecting;
    this.conceal('loading','正在连接牌桌…');
    const visit = this.visit;
    this.connecting = Promise.resolve().then(() => {
      if (visit === this.visit) return this.loadTable(visit);
    }).finally(() => { if (visit === this.visit) this.connecting = null; });
    return this.connecting;
  },
  async loadTable(visit) {
    let tag;
    try {
      if (!service.ready()) throw Error('暂时无法连接牌桌。');
      tag = await service.session(true);
      if (!tag) throw Error('请先登录。');
    } catch (e) {
      if (visit !== this.visit) return;
      if (this.owner || service.currentTag() || service.hasSession?.()) return this.block(e.status === 401 ? '请先登录，再重新连接牌桌。' : '暂时无法连接牌桌，请检查网络后重试。');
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
      const view = await service.api('table-get',{activeOnly:true},tag);
      if (visit !== this.visit || !this.checkOwner(tag)) return;
      this.setData({mode:'online'});
      if (!view.hand || view.hand.result) { this.accept(view); return; }
      // An entry read only identifies the candidate. Do not arm its turn clock yet.
      const handId = view.hand.handId;
      this.version = view.version;
      const resumed = await this.command('table-resume',{handId},'正在确认上一手…');
      if (resumed?.hand?.result && visit === this.visit && this.hand === resumed.hand) await this.start();
    } catch { if (visit === this.visit) this.block('暂时无法读取牌局，请重新连接。'); }
  },
  useOffline() {
    if (!this.visible || this.data.mode !== 'guest' || service.currentTag() || service.hasSession?.()) return;
    if (this.owner !== '') this.resetOwner('');
    this.setData({...emptyTable,turn:`idle/${this.epoch}`,mode:'offline',status:'离线练习，仅本次有效，不计战绩。',stats:this.stats,lastSave:this.lastSave});
    const h = this.hand;
    if (!h || h.result) { this.hand = null; return; }
    const last = h.lastPlayerActionAt ?? (typeof h.startedAt === 'number' ? h.startedAt : Date.parse(h.startedAt));
    if (Date.now() - last > RESUME_IDLE_MS) {
      practice().resign(h); this.runTurn(); this.start();
    } else this.runTurn();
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
    this.clearTimers(); this.setData({busy:true,polling,status,autoNext:false});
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
      if (route === 'table-resume' && view.hand?.handId !== input.handId) throw Error('无法确认上一手');
      const unchangedPoll = polling && view.version === this.version;
      const natural = (polling || route === 'table-act') && view.hand?.handId === input.handId;
      this.accept(view,unchangedPoll,natural); return submitted && view;
    } catch (e) {
      if (!current()) return false;
      // A conflict read observes the winner. It is not a new entry or permission
      // to repeat the losing command, even if the winner settled the same hand.
      if (e.status === 409) {
        try {
          const latest = await service.api('table-get',{},tag);
          if (!current()) return false;
          if (route === 'table-resume' && latest.hand && !latest.hand.result) {
            // This version has not passed a resume check. In particular it might
            // still be idle; polling an expired clock here would advance it.
            this.block('牌局已变化，请重新连接以继续。');
          } else this.accept(latest);
          return false;
        } catch { if (!current()) return false; }
      }
      this.block('暂时无法确认牌局，请重新连接后查看。');
      return false;
    } finally { if (this.pending === pending) this.pending = null; }
  },
  accept({version,hand},unchangedPoll = false,natural = false) {
    if (version == null || hand === undefined) throw Error('无法确认牌局，请重新连接。');
    this.version = version; this.hand = hand; this.openNote = 0;
    this.setData({busy:false,polling:false,stats:this.stats,lastSave:this.lastSave});
    if (!hand) { this.setData({...emptyTable,turn:`idle/${this.epoch}`,status:'选择筹码和位置，开始一手。'}); return; }
    this.runTurn(unchangedPoll,natural);
  },
  toggleSettings() { this.setData({settingsOpen:!this.data.settingsOpen}); },
  leaveTable() {
    if (this.data.autoNext) this.cancelNext();
    if (!this.data.active) return wx.switchTab({url:'/pages/analysis/index'});
    this.stop({currentTarget:{dataset:{hand:this.hand.handId}}});
  },
  changeStack(e) { if (!this.data.active && !this.data.busy) this.setData({stackIndex:Number(e.detail.value)}); },
  changeSeat(e) { if (!this.data.active && !this.data.busy) this.setData({seatIndex:Number(e.detail.value)}); },
  start(e) {
    if ((e && e.currentTarget.dataset.turn !== this.data.turn) || !this.playable() || this.hand && !this.hand.result) return;
    const stack = STACKS[this.data.stackIndex], seatMode = modes[this.data.seatIndex];
    if (this.owner) return this.command('table-start',{stack,seatMode},'正在发牌…');
    const pick = practice().chooseSeat(seatMode,this.nextPos);
    this.nextPos = pick.next; this.hand = practice().createHand({heroPos:pick.pos,stack});
    this.hand.lastPlayerActionAt = Date.now(); this.setData({autoNext:false});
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
      const ack = await this.command('table-quick-fold',{handId},'正在结算本手…');
      if (!ack || this.visit !== visit || this.hand !== ack.hand || this.hand?.handId !== handId ||
          this.hand.result?.reason !== '快捷弃牌并开始下一局') return;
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
      const ack = await this.command('table-end',{handId},'正在结算本手…');
      if (!ack || this.visit !== visit || this.hand !== ack.hand || this.hand?.handId !== handId || !this.hand.result) return;
    } else { practice().resign(this.hand); this.runTurn(); }
    if (next) return this.start();
  },
  cancelNext(e) {
    if (!this.data.autoNext || (e && e.currentTarget.dataset.hand !== this.hand?.handId)) return;
    this.clearTimers(); this.setData({autoNext:false,status:'本手已结束，可开下一手'});
  },
  runTurn(unchangedPoll = false,natural = false) {
    this.clearTimers();
    const h = this.hand, epoch = this.epoch;
    if (!this.playable() || !h) return;
    if (h.result) {
      this.record(h); this.render();
      if (natural && ['showdown','其他人都弃牌'].includes(h.result.reason)) {
        this.setData({autoNext:true,status:`你的净收益 ${signed(h.result.net)} BB · 即将开始下一手`});
        this.nextTimer = setTimeout(() => {
          if (epoch === this.epoch && this.hand === h && this.data.autoNext) this.start();
        },OUTCOME_MS);
      }
      return;
    }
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
    if (this.owner) return this.command('table-next',{handId:h.handId},h.actor === h.heroPos ? '正在确认行动时间…' : '对手行动中…');
    if (h.actor === h.heroPos) practice().act(h,h.actor,{action:limits(h).call ? 'fold' : 'check'},'玩家超时');
    else {
      const reply = policy().localDecision(practice().perspective(h));
      const step = practice().act(h,h.actor,reply,'本地策略（离线模式）');
      this.notes[step.seq] = reply.rationale;
    }
    this.runTurn(false,true);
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
    if (this.owner) return this.command('table-act',{handId:h.handId,...move},'正在确认你的行动…');
    const ctx = practice().perspective(h), advice = policy().localDecision(ctx);
    const step = practice().act(h,h.heroPos,move,'玩家');
    h.lastPlayerActionAt = Date.now();
    this.coaches.push({seq:step.seq,label:`${streets[step.street]} · ${actionText(step)}`,
      text:`参考行动：${actionText(practice().legalAction(advice,ctx.limits,ctx.highBet))}。${advice.rationale}`});
    this.runTurn(false,true);
  },
  record(h) {
    if (this.lastId === h.handId) return;
    this.lastId = h.handId;
    const r = h.result, hands = this.stats.hands+1, wins = this.stats.wins+Number(r.winners.includes(h.heroPos));
    this.stats = {hands,wins,net:bb(this.stats.net+r.net),rate:Math.round(100*wins/hands)+'%'};
    this.lastSave = `最近一手：${signed(r.net)} BB · ${this.owner ? '已计入战绩' : '离线练习，不计战绩'}`;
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
        mark:s.folded ? '弃牌' : s.allIn ? '全下' : '',cards:show ? s.holeCards.map(cardFace) : [],
        strength:!this.owner && r ? require('../../lib/cards').abBestHandFrom7(s.holeCards,h.board).desc : '',
        payout:r ? r.payouts[s.pos] || 0 : 0,winner:!!r && r.winners.includes(s.pos),actor:s.pos === h.actor};
    });
    const rows = h.actions.map(a => {
      const note = r && (this.owner ? a.rationale : this.notes[a.seq]);
      const timeout = a.source === '玩家超时' ? '（超时）' : '';
      return {seq:a.seq,text:`${streets[a.street]} · ${a.pos.toUpperCase()} ${actionText(a)}${timeout}`,hasNote:!!note,note:this.openNote === a.seq ? note : ''};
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
      community:h.board.map(cardFace),raiseLabel:h.highBet ? '加注' : '下注',
      ...sizing,sizeChoices:choices,sizeMenu:['选择本街总额', ...choices.map(s => s.label)],publicLine:mine ? sinceHero(h) : '',
      status:r ? (this.data.autoNext ? this.data.status : '本手已结束，可开下一手') : mine ? '轮到你行动' : `${hero.folded ? '你已弃牌，旁观中。' : ''}${blindBadges[h.actor] || '对手'}${this.owner ? '行动中' : '思考中'}…`,
      replayUrl:r && this.owner ? `/review/pages/replay/index?handId=${encodeURIComponent(h.handId)}&step=${rows.length+1}` : '',
      result:r ? `${r.reason === 'showdown' ? '摊牌' : r.reason} · ${r.winners.join('、').toUpperCase()} 胜 · 你的净收益 ${signed(r.net)} BB` : '',
      potLines:r ? r.pots.map((p,i) => p.refund ? `${p.refund.toUpperCase()} 未被跟注，退回 ${p.amount} BB` : `${i ? '边池 '+i : '主池'} ${p.amount} BB · 有资格：${p.eligible.join('、').toUpperCase()}`) : []});
  }
});
