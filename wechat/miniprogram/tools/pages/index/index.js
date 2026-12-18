const {tools, OUTS_OPTIONS} = require('../../reference');
const {cardFace, suitParts} = require('../../../lib/suit-text');
const model = require('../../models');
const {randomValue, scenarios} = require('../../simulation');
const pageSize = 25;
const newStreet = i => ({name:model.streets[i],action:2,size:i?'5':'2.5',eq:'50'});
const ds = e => e.currentTarget.dataset;
function displayResult(id, result) {
  if (id === 'board') return {...result, cards:result.cards.map(cardFace)};
  if (id === 'knowledge') return {...result, sections:result.sections.map(section => {
    const lineParts = {};
    section.lines.forEach((line,i) => {
      const parts = suitParts(line);
      if (parts.some(p => p.tone)) lineParts[i] = parts;
    });
    return {...section, lineParts};
  })};
  if (id === 'eqdist') {
    // The hand column is either a range class (AKs) or two normalized cards (AsKd).
    for (const {cells} of result.table.rows) {
      const hand = cells[0];
      if (/^(?:[2-9TJQKA][shdc]){2}$/.test(hand.value))
        hand.parts = [cardFace(hand.value.slice(0,2)), {text:' ',tone:''}, cardFace(hand.value.slice(2))];
    }
  }
  return result;
}
Page({
  data:{tools,actions:model.actions,tool:'rankings',toolIndex:0,values:{},form:[],choices:[],mev:[],result:{},busy:false,error:'',detail:'',pageNo:0,pageCount:0},
  onLoad(options) {
    this.forms={}; this.generation=0; this.streets=model.streets.map((_,i)=>newStreet(i));
    if (['showdown','builder'].includes(options?.tool)) return wx.redirectTo({url:`/tools/pages/${options.tool}/index`});
    this.selectTool((options||{}).tool);
  },
  onHide() { if(this.data.busy) this.cancel(); },
  onUnload() { this.stopJob(); },
  changeTool(e) {
    const id = tools[Number(e.detail.value)].id;
    if (id === 'showdown' || id === 'builder') return wx.navigateTo({url:`/tools/pages/${id}/index`});
    this.selectTool(id);
  },
  selectTool(id) {
    this.stopJob();
    const toolIndex=Math.max(0,tools.findIndex(t=>t.id===id)), tool=tools[toolIndex].id;
    const values=this.forms[tool] || (this.forms[tool]=model.defaults(tool));
    this.rankingTable=null;
    this.setData({tool,toolIndex,title:tools[toolIndex].title,description:model.notes[tool]||'',values:{...values},
      form:model.fields[tool],choices:model.picks[tool]||[],heavy:!!scenarios[tool],mev:this.streets.slice(),customOuts:OUTS_OPTIONS.length-1,
      busy:false,error:'',detail:'',result:{},pageCount:0,pageNo:0,progress:0});
    if (!scenarios[tool]) this.run();
  },
  stopJob() { clearTimeout(this.timer); this.timer=null; this.generation++; },
  cancel() { this.stopJob(); this.setData({busy:false,progress:0,error:'计算已取消，可以重新运行。'}); },
  update(key,value) {
    const id=this.data.tool; this.forms[id][key]=value;
    this.stopJob(); this.setData({['values.'+key]:value,busy:false,error:'',detail:'',result:{},pageCount:0});
    if(!scenarios[id]) this.run();
  },
  input(e) { this.update(ds(e).key,e.detail.value); },
  choice(e) { this.update(ds(e).key,Number(e.detail.value)); },
  random(e) {
    const {key,kind,count}=ds(e);
    try { this.update(key,randomValue(this.data.tool,this.data.values,key,kind,Number(count))); }
    catch(err) { this.stopJob(); this.setData({busy:false,error:err.message,result:{}}); }
  },
  importRange() {
    const page=getCurrentPages().slice(0,-1).reverse().find(p=>p.route==='pages/analysis/index');
    if (!page || !page.w) return this.setData({error:'未找到范围矩阵，请从范围分析页进入，或手动输入。'});
    const keys=Object.entries(page.w.grid).filter(([,action])=>action && action!=='fold' && !String(action).endsWith(':0')).map(([key])=>key);
    this.update('rankRange',keys.join(', ') || 'AA:0');
  },
  seat(e) { this.update('selectedSeat',ds(e).id); },
  cell(e) { const item=this.data.result.grid[Number(ds(e).i)]; this.setData({detail:item.key+' · '+item.detail}); },
  addStreet() {
    const i=model.streets.findIndex(name=>!this.streets.some(row=>row.name===name));
    if(i<0) return;
    this.streets.push(newStreet(i)); this.streets.sort((a,b)=>model.streets.indexOf(a.name)-model.streets.indexOf(b.name)); this.streetChange();
  },
  removeStreet(e) { this.streets.splice(Number(ds(e).i),1); this.streetChange(); },
  editStreet(e) {
    const {i,key}=ds(e); this.streets[i][key]=key==='action'?Number(e.detail.value):e.detail.value; this.streetChange();
  },
  streetChange() { this.setData({mev:this.streets.slice()}); this.run(); },
  rankPage(e) { this.showPage(this.data.pageNo+Number(ds(e).delta)); },
  showPage(i) {
    const t=this.rankingTable, pageCount=Math.max(1,Math.ceil(t.rows.length/pageSize)), pageNo=Math.min(Math.max(0,i),pageCount-1);
    this.setData({pageCount,pageNo,result:{table:{headers:t.headers,rows:t.rows.slice(pageNo*pageSize,(pageNo+1)*pageSize)},note:`共 ${t.rows.length} 种起手牌`}});
  },
  run() {
    this.stopJob(); const token=this.generation, id=this.data.tool, v=this.forms[id];
    this.setData({error:'',detail:'',busy:false,pageCount:0});
    const fail=err=>this.setData({error:err.message || '计算失败',result:{},busy:false});
    if (!scenarios[id]) {
      try {
        const result=model.calculate(id,v,this.streets);
        if (id==='rankings') { this.rankingTable=result.table; this.showPage(0); }
        else this.setData({result:displayResult(id,result)});
      } catch(err) { fail(err); }
      return;
    }
    const job=model.calculationJob(id,{...v}); let lastUpdate=0;
    this.setData({result:{},busy:true,progress:0});
    const tick=()=>{
      if (token!==this.generation) return;
      try {
        const start=Date.now(); let step;
        do {
          step=job.next();
          if(step.done) { this.timer=null; this.setData({result:displayResult(id,step.value),busy:false,progress:100}); return; }
        } while (Date.now()-start<10);
        if(start-lastUpdate>=150) { this.setData({progress:Math.floor(step.value*100)}); lastUpdate=start; }
        this.timer=setTimeout(tick,0);
      } catch(err) { fail(err); }
    };
    this.timer=setTimeout(tick,0);
  }
});
