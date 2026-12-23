const { api } = require('../../../lib/service');
const { displayParts, positions, streets, boardSize, bb, cards, pos, date, actionText } = require('../../format');
const { abRiverCallSpot, abRiverCallEquity, randomRange } = require('../../river');
const pct = n=>`${Number((100*n).toFixed(2))}%`;
function noteFor(hand, feedback, action) {
  if (!action) return null;
  const coach=action.pos===hand.heroPos, source=action.source || '';
  if (coach && source==='玩家超时') return {title:'超时自动行动',text:'',empty:'本步不是玩家主动操作，无行动点评。'};
  const title=coach?'我的行动点评':'决策依据';
  const row=action.requestId && feedback.find(f=>f.handId===hand.handId && f.seq===action.seq && f.requestId===action.requestId && f.kind===(coach?'coach':'decision'));
  const text=row && (!row.status || row.status==='ok') ? [coach && row.comment, row.rationale && (coach?'点评依据：':'')+row.rationale].filter(Boolean).join('\n') : '';
  const empty=row?.status==='unavailable' ? `${title}暂不可用。` : coach && action.requestId ? '暂无本步点评，可稍后刷新查看。' : `本步未记录${coach?'点评':title}。`;
  return {title,text,empty};
}
// Only this projection crosses into the view. All future actions, opponent cards and unopened notes stay in JS.
function frame(hand, step) {
  const end=hand.actions.length+1, final=step===end, played=hand.actions.slice(0,step);
  const a=step && !final ? hand.actions[step-1] : null, snap=played[played.length-1] || hand.initial;
  const folded=new Set(played.filter(a=>a.action==='fold').map(a=>a.pos));
  if (final && ['提前弃牌，按当前牌力结算','快捷弃牌并开始下一局'].includes(hand.reason)) folded.add(hand.heroPos);
  const heroIndex=positions.indexOf(hand.heroPos);
  const seats=positions.map((_,i)=>hand.seats.find(s=>s.pos===positions[(heroIndex+i+2)%6])).filter(Boolean).map(s=>{
    const hero=s.pos===hand.heroPos, winner=final && hand.winners.includes(s.pos);
    const stack=snap.stacks[s.pos]+(final ? hand.payouts[s.pos] || 0 : 0);
    const shown=hero || final ? cards(s.holeCards) : '未公开';
    return {pos:pos(s.pos),hero,acting:a?.pos===s.pos,folded:folded.has(s.pos),winner,
      cards:shown,cardParts:displayParts(shown),stack:bb(Math.round(stack*10)/10)};
  });
  const visibleBoard=final ? hand.board : snap.board.slice(0,boardSize[a?.street] || 0);
  let streetPot=hand.initial.pot;
  const timeline=Object.entries(boardSize).map(([street,size])=>{
    const actions=played.filter(a=>a.street===street), visible=!size || actions.length>0 || visibleBoard.length>=size;
    if (actions.length) streetPot=actions[actions.length-1].pot;
    return {street:streets[street],visible,pot:visible ? bb(streetPot) : '',
      board:visible ? visibleBoard.slice(0,size).map(c=>{const label=cards([c]);return {label,parts:displayParts(label)};}) : [],
      actions:actions.map(a=>{
        const before = a.seq === 1 ? hand.initial : hand.actions[a.seq-2];
        return {seq:a.seq,pos:pos(a.pos),hero:a.pos===hand.heroPos,action:actionText(a),
          stack:`${bb(before.stacks[a.pos])} → ${bb(a.stacks[a.pos])}`,pot:bb(a.pot)};
      })};
  });
  let summary='';
  if (final) {
    const payouts=Object.entries(hand.payouts).map(([p,n])=>`${pos(p)} ${bb(n)}`).join('、');
    const refunds=(hand.pots || []).filter(p=>p.refund).map(p=>`${pos(p.refund)} ${bb(p.amount)}`).join('、');
    const reason=hand.reason==='showdown' ? '摊牌' : ['摊牌','其他人都弃牌','提前弃牌，按当前牌力结算','快捷弃牌并开始下一局'].includes(hand.reason) ? hand.reason : '';
    summary=`${reason ? '结算原因：'+reason+' · ' : ''}获胜位置：${hand.winners.map(pos).join('、')} · 到账（含退回）：${payouts}${refunds?' · 未跟注退回：'+refunds:''} · 你的盈亏：${bb(hand.net)}`;
  }
  const board=cards(visibleBoard);
  return {step,end,final,stage:final ? '最终结算' : a ? `行动 ${a.seq} · ${streets[a.street]}` : '开局（已下盲注）', seats,timeline,summary,summaryParts:displayParts(summary),
    board,boardParts:displayParts(board),pot:bb(final ? hand.pot : snap.pot),
    action:a ? `${pos(a.pos)} · ${actionText(a)}${a.source==='玩家超时'?'（超时自动行动）':''}` : final ? '' : `盲注：SB ${bb(hand.blinds.sb)} / BB ${bb(hand.blinds.bb)}`,
    canSave:!!a && a.pos===hand.heroPos};
}
Page({
  data:{detail:false,page:1,hands:[],nextPage:false,busy:false,view:null,playing:false,maxSeen:0,notice:''},
  onLoad(options={}) {
    this.version=this.saveVersion=0; this.timer=null;
    if (!options.handId) return this.list(1);
    this.handId=options.handId; this.startStep=Number(options.step || 0);
    this.setData({detail:true,handId:this.handId}); return this.readHand();
  },
  onHide() { this.pause(); },
  onUnload() { this.pause(); ++this.version; ++this.saveVersion; this.hand=null; this.feedback=[]; },
  async list(page) {
    if (!Number.isInteger(page) || page<1 || page>100000) return;
    const version=++this.version;
    this.setData({page,busy:true,hands:[],nextPage:false,status:'正在读取历史牌局…'});
    try {
      const {hands}=await api('list',{page}); if (version!==this.version) return;
      const rows=hands.slice(0,20).map(h=>{
        const when=new Date(h.startedAt), two=n=>String(n).padStart(2,'0');
        const shortDate=h.startedAt && Number.isFinite(when.getTime()) ? `${two(when.getMonth()+1)}/${two(when.getDate())} ${two(when.getHours())}:${two(when.getMinutes())}` : '未记录';
        const winners=h.winners.map(pos), hero=`${pos(h.heroPos)} ${cards(h.heroCards)}`;
        return {handId:h.handId,date:date(h.startedAt),shortDate,hero,heroParts:displayParts(hero),net:Number.isFinite(h.net)?h.net:'—',pot:Number.isFinite(h.pot)?h.pot:'—',winners:winners.join('、'),winnerLabel:winners.length>1?`${winners.length} 人`:winners[0] || '—'};
      });
      this.setData({busy:false,nextPage:hands.length>=20,hands:rows,status:rows.length?'选择一手牌查看回放。':'本页暂无已保存牌局。'});
    } catch (e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '未能读取牌局列表，请刷新重试。'}); }
  },
  refreshList() { return this.list(this.data.page); }, prevPage() { return this.list(this.data.page-1); }, nextPage() { if (this.data.nextPage) return this.list(this.data.page+1); },
  openHand(e) { wx.navigateTo({url:'/review/pages/replay/index?handId='+encodeURIComponent(e.currentTarget.dataset.id)}); },
  async readHand() {
    this.pause(); const version=++this.version; ++this.saveVersion;
    this.setData({busy:true,status:'正在读取牌局与点评…',saving:false,notice:''});
    try {
      const {hand,feedback}=await api('get',{handId:this.handId}); if (version!==this.version) return;
      const step=this.data.view ? this.data.view.step : this.startStep;
      if (hand.handId!==this.handId || !Array.isArray(hand.actions) || !Array.isArray(hand.seats) || !Number.isInteger(step) || step<0 || step>hand.actions.length+1) throw Error('无效的回放步骤');
      this.hand=hand; this.feedback=Array.isArray(feedback)?feedback:[]; this.render(step);
      this.setData({busy:false,status:`${date(hand.startedAt)} · ${pos(hand.heroPos)} · 只读复盘`});
    } catch (e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '该手牌局暂不可用，请刷新重试。'}); }
  },
  render(step) {
    ++this.saveVersion;
    const view=frame(this.hand,step), action=this.hand.actions[step-1];
    if (view.final) this.pause();
    const spot=abRiverCallSpot(this.hand,step); this.spot=spot;
    const excess=spot && Number((spot.pot+spot.cost-spot.finalPot).toFixed(3));
    const price=spot ? `行动前底池 ${bb(spot.pot)} · 需跟注 ${bb(spot.cost)} · 可争夺底池 ${bb(spot.finalPot)} · 盈亏平衡 ${pct(spot.threshold)}${excess>0?` · 已扣除无人跟注的 ${bb(excess)}`:''}` : '';
    const current=noteFor(this.hand,this.feedback,action);
    const heroNotes=[], opponentNotes=[];
    if (view.final) for (const a of this.hand.actions) {
      const n=noteFor(this.hand,this.feedback,a), label=`#${a.seq} · ${streets[a.street]} · ${pos(a.pos)} ${actionText(a)}`;
      if (a.pos===this.hand.heroPos) heroNotes.push({seq:a.seq,label,text:n.text,textParts:displayParts(n.text),empty:n.empty});
      else if (n.text) opponentNotes.push(`${label}\n${n.title}：${n.text}`);
    }
    this.hiddenNote=view.final ? opponentNotes.join('\n\n') : current?.text || '';
    const gated=!!this.hiddenNote && !view.canSave, note=gated?'':this.hiddenNote;
    this.setData({view,heroNotes,maxSeen:Math.max(step,this.data.maxSeen),gated,note,noteParts:displayParts(note),
      noteTitle:current?.title || '',emptyNote:this.hiddenNote?'':current?.empty || '',
      price,analysis:false,range:'',result:'',saving:false,notice:''});
  },
  pause() { if (this.timer!=null) clearInterval(this.timer); this.timer=null; if (this.data.playing) this.setData({playing:false}); },
  seek(step) { if (this.data.busy || !this.hand || !Number.isInteger(step) || step<0 || step>this.hand.actions.length+1) return; this.pause(); this.render(step); },
  slider(e) { const n=Number(e.detail.value); if (n<=this.data.maxSeen) this.seek(n); },
  jump(e) { const n=Number(e.currentTarget.dataset.step); if (n<=this.data.maxSeen) this.seek(n); },
  fullRecord() { if (this.hand) this.seek(this.hand.actions.length+1); },
  previous() { this.seek(this.data.view.step-1); }, next() { this.seek(this.data.view.step+1); },
  play() {
    if (this.timer!=null) return this.pause(); if (!this.hand || this.data.busy || this.data.view.final) return;
    this.setData({playing:true}); this.timer=setInterval(()=>this.render(this.data.view.step+1),1400);
  },
  toggleNote() { this.pause(); const note=this.data.note?'':this.hiddenNote; this.setData({note,noteParts:displayParts(note)}); },
  async save() {
    if (!this.data.view?.canSave || this.data.saving || this.data.busy) return;
    this.pause(); const version=++this.saveVersion;
    this.setData({saving:true,notice:'正在收藏…'});
    try {
      const r=await api('notebook-add',{handId:this.handId,seq:this.data.view.step}); if (!r.ok) throw Error('未能保存');
      if (version===this.saveVersion) this.setData({saving:false,notice:'已收藏，同一决策不会重复添加。'});
    } catch (e) { if (version===this.saveVersion) this.setData({saving:false,notice:e.userMessage || '收藏未完成，请稍后重试。'}); }
  },
  toggleAnalysis() { if (this.spot) { this.pause(); this.setData({analysis:!this.data.analysis}); } },
  editRange(e) { this.setData({range:e.detail.value,result:''}); },
  random() { if (this.spot) this.setData({range:randomRange(this.spot),result:''}); },
  calculate() {
    if (!this.spot || !this.data.analysis) return;
    const r=abRiverCallEquity(this.spot,this.data.range);
    this.setData({result:r ? `可用组合 ${r.combos} · 权益 ${pct(r.equity)} · 跟注 EV ${r.ev>0?'+':''}${bb(Number(r.ev.toFixed(3)))}` : '没有可计算的组合，请检查范围格式、权重或已知牌冲突。'});
  }
});
