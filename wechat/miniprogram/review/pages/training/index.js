const { api } = require('../../../lib/service');
const { displayParts,positions,streets,boardSize,bb,cards,pos,date,actionText } = require('../../format');
const labels={bbVsBtn:'大盲面对按钮位开池',facingThreeBet:'开池后面对 3-bet',flopCBet:'翻牌圈持续下注机会'};
const ref = ({handId,seq})=>({handId,seq});
function sample(refs) {
  const pool=refs.slice();
  if (pool.length>10) for (let i=0;i<10;i++) {
    const j=i+Math.floor(Math.random()*(pool.length-i)); [pool[i],pool[j]]=[pool[j],pool[i]];
  }
  return pool.slice(0,10).map(ref);
}
function question(data, target) {
  const spot=`${streets[data.street]} · 你的位置：${pos(data.heroPos)} · 手牌：${cards(data.heroCards.slice(0,2))}\n盲注：SB ${bb(data.blinds.sb)} / BB ${bb(data.blinds.bb)}\n公共牌：${cards(data.board.slice(0,boardSize[data.street] || 0))} · 底池：${bb(data.pot)}\n各位置剩余筹码：${positions.map(p=>`${pos(p)} ${bb(data.stacks[p])}`).join(' · ')}`;
  return {spot,spotParts:displayParts(spot),
    history:data.actions.slice(0,target.seq-1).map(a=>`${streets[a.street]} · ${pos(a.pos)} · ${actionText(a)}`).join('\n') || '此前尚无行动。' };
}
function comparison(data, own) {
  if (!data.action) throw Error('原行动未返回');
  const comparison=`你的答案：${own}\n原行动：${actionText(data)}\n教练点评：${data.comment || '未记录'}\n点评依据：${data.rationale || '未记录'}`;
  return {comparison,comparisonParts:displayParts(comparison)};
}
const exitMessage='退出本组训练？本轮答案不会保存。';
Page({
  data:{mode:'notebook',stage:'list',page:1,rows:[],scenarios:[],hasMore:false,busy:false,question:null,answer:'',reason:'',review:[]},
  onLoad(options={}) {
    this.version=0; this.batch=null; this.guarded=false;
    this.setData({mode:options.mode==='drill'?'drill':'notebook'});
    return this.loadList(1);
  },
  onUnload() { ++this.version; this.guard(false); this.batch=this.target=null; },
  guard(on) {
    if (this.guarded===on) return; this.guarded=on;
    if (on) wx.enableAlertBeforeUnload({message:exitMessage}); else wx.disableAlertBeforeUnload();
  },
  async loadList(page) {
    if (!Number.isInteger(page) || page<1 || page>100000 || this.guarded) return;
    const version=++this.version, drill=this.data.mode==='drill';
    this.batch=this.target=null; this.pool={};
    this.setData({page,stage:'list',rows:[],scenarios:[],hasMore:false,busy:true,status:'正在读取…',review:[],question:null,answer:'',reason:'',retry:''});
    try {
      if (drill) {
        const {scenarios}=await api('drill-list',{}); if (version!==this.version) return;
        this.pool=scenarios;
        const choices=Object.keys(labels).map(key=>({key,label:labels[key],count:scenarios[key].length}));
        this.setData({scenarios:choices,status:choices.some(c=>c.count)?'选择场景，每组最多 10 手；整组提交后对照。':'最近保存的 100 手牌中还没有这些场景。',busy:false});
      } else {
        const {rows,hasMore}=await api('notebook-list',{page}); if (version!==this.version) return;
        this.setData({rows:rows.map(r=>({...ref(r),key:`${r.handId}/${r.seq}`,label:`${date(r.endedAt)} · ${pos(r.heroPos)} · ${streets[r.street]} · 第 ${r.seq} 步`})),hasMore,busy:false,status:rows.length?'选择一条玩家决策重做。':'本页暂无收藏，可从历史回放收藏自己的行动。'});
      }
    } catch (e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '读取失败，请刷新重试。'}); }
  },
  refresh() { return this.loadList(this.data.page); }, prev() { return this.loadList(this.data.page-1); }, next() { if (this.data.hasMore) return this.loadList(this.data.page+1); },
  remove(e) {
    if (this.data.busy || this.data.stage!=='list') return;
    const row=this.data.rows[e.currentTarget.dataset.index], version=this.version;
    wx.showModal({title:'移除这条收藏？',content:`${row.label}。原牌局不会删除。`,success:async res=>{
      if (!res.confirm || version!==this.version) return;
      const v=++this.version; this.setData({busy:true,status:'正在移除…'});
      try {
        if (!(await api('notebook-remove',ref(row))).ok) throw Error('未移除');
        if (v===this.version) await this.loadList(this.data.rows.length===1 ? Math.max(1,this.data.page-1) : this.data.page);
      } catch (err) { if (v===this.version) this.setData({busy:false,status:err.userMessage || '移除失败，请重试。'}); }
    }});
  },
  startNotebook(e) {
    if (this.data.busy || this.data.stage!=='list') return;
    this.target=ref(this.data.rows[e.currentTarget.dataset.index]); return this.loadPrompt();
  },
  startGroup(e) {
    const key=e.currentTarget.dataset.key;
    if (this.data.busy || this.data.stage!=='list' || !this.pool[key]?.length) return;
    const refs=sample(this.pool[key]); this.batch={label:labels[key],refs,answers:[]}; this.target=refs[0];
    this.guard(true); return this.loadPrompt();
  },
  async loadPrompt() {
    const version=++this.version, target=this.target, batch=this.batch;
    const title=batch ? `${batch.label} · 第 ${batch.answers.length+1} / ${batch.refs.length} 手` : '重做决策';
    this.setData({stage:'practice',title,busy:true,question:null,answer:'',reason:'',review:[],status:'正在读取行动前的牌面…',retry:''});
    try {
      const data=await api(batch?'drill-prompt':'notebook-prompt',target); if (version!==this.version) return;
      this.setData({question:question(data,target),busy:false,status:'写下自己的行动后再提交。'});
    } catch (e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '未能读取题目，请重试。',retry:'prompt'}); }
  },
  editAnswer(e) { this.setData({answer:e.detail.value}); }, editReason(e) { this.setData({reason:e.detail.value}); },
  async submit() {
    if (this.data.busy || this.data.stage!=='practice' || !this.target || !this.data.question) return;
    const own=this.data.answer.trim(), why=this.data.reason.trim(); if (!own) { this.setData({status:'请先写下自己的行动。'}); return; }
    const entry={...this.data.question,own:why ? `${own}\n你的理由：${why}` : own};
    if (this.batch) {
      this.batch.answers.push(entry); this.target=this.batch.refs[this.batch.answers.length] || null;
      return this.target ? this.loadPrompt() : this.reviewGroup();
    }
    const version=++this.version; this.setData({busy:true,status:'正在读取原行动和点评…'});
    try {
      const r=await api('notebook-reveal',this.target); if (version!==this.version) return;
      this.setData({stage:'review',review:[{n:1,...this.data.question,...comparison(r,own)}],busy:false,title:'本次决策对照',status:'原行动是当时的选择，不是标准答案。'});
    } catch(e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '读取对照失败，可重新提交。'}); }
  },
  async reviewGroup() {
    const version=++this.version, batch=this.batch;
    this.setData({stage:'review',title:`${batch.label} · 整组复盘`,question:null,answer:'',reason:'',review:[],busy:true,status:'正在读取整组原行动和点评…',retry:''});
    try {
      const review=[];
      for (const [i,entry] of batch.answers.entries()) {
        const r=await api('drill-reveal',batch.refs[i]); if (version!==this.version) return;
        review.push({n:i+1,spot:entry.spot,spotParts:entry.spotParts,history:entry.history,...comparison(r,entry.own)});
      }
      this.guard(false); this.setData({busy:false,review,status:'本组已完成。原行动是当时的选择，不是标准答案。'});
    } catch(e) { if (version===this.version) this.setData({busy:false,status:e.userMessage || '未能读取复盘，请重试。',retry:'reveal'}); }
  },
  retry() { if (this.data.retry==='prompt') return this.loadPrompt(); if (this.data.retry==='reveal') return this.reviewGroup(); },
  back() {
    if (!this.guarded) return this.refresh();
    const batch=this.batch;
    wx.showModal({title:'退出专项训练',content:exitMessage,success:r=>{
      if (r.confirm && batch===this.batch) { this.guard(false); this.refresh(); }
    }});
  }
});
