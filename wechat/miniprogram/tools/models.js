const ref = require('./reference');
const sim = require('./simulation');
const estimates = require('./estimates');
const {comboCount} = require('../lib/range');

const hands = [], known = new Set();
for (const row of ref.HAND_DATA.concat(estimates)) {
  if (!known.has(row.h)) { known.add(row.h); hands.push(row); }
}
const actionKeys = ['check','call','bet','raise','fold'], actions = ['过牌','跟注','下注','加注','弃牌'];
const streets = ['翻前','翻牌','转牌','河牌'];
const field = (key,label,initial,type='digit',random=[]) => ({key,label,initial,type,random});
const fields = Object.assign({},ref.fields,{
  equity:ref.fields.equity.map(f => f.key === 'eqVillain' ? {...f,label:'对手底牌 / 范围',hint:'如 Kh Kd 或 QQ+',random:[{kind:'hand',label:'随机底牌'},...f.random]} : f),
  rankings:[field('rankRange','只显示此范围（留空显示全部）','','text',[{kind:'range',label:'随机范围'}])],
  knowledge:[field('knowledgeSearch','查找知识点（例如 河牌、SPR、葫芦）','','text')],
  betting:[field('betPot','下注前底池 (BB)','12'),field('betPct','下注占底池 (%)','33.33')],
  outs:[field('customOuts','自定义不重复的 Outs（0–47）','8')]
});
const pick = (key,label,options) => ({key,label,options});
const picks = {
  rankings:[pick('sort','排序依据',['原表顺序','手牌','类型','组合数','单挑胜率','对四人胜率']),pick('dir','顺序',['降序','升序'])],
  outs:[pick('outs','听牌类型',ref.OUTS_OPTIONS.map(o => o.name))], position:[pick('tableSize','桌人数',['6 人桌','9 人桌'])],
  pushfold:[pick('depth','有效筹码',['5 BB','8 BB','10 BB','15 BB']),pick('seat','位置',['BTN','CO','HJ','UTG'])],
  board:[pick('aggressor','翻前进攻方',['我','对手'])],spr:[pick('street','街',['翻牌','转牌','河牌'])]
};
function defaults(id) {
  const v={}; for (const f of fields[id]) v[f.key]=f.initial;
  for (const p of picks[id] || []) v[p.key]=0;
  if (id==='rankings') v.sort=4;
  if (id==='board') v.boardInput='Ah Kd 7s';
  return v;
}
const notes = Object.assign({},ref.notes,{
  rankings:'单挑与对四名随机对手的参考胜率。* 表示网页缺项，以每手 5000 次固定种子发牌估算；其余为网页近似值。',
  potodds:'跟注情境：当前池已含对手下注。最多可跟仅按直接赔率计算，不含未来下注或抽水。M 按每圈必付的盲注和前注计算。',
  outs:'假设翻牌已知五张牌，补牌固定且不重复。命中不等于赢；只能看到转牌时，不要按两街的价格跟注。',
  pushfold:'红色为全下，灰色为弃牌。点手牌查看详情。来自网页简化参考表，HJ 对应中位表，并非求解器策略。',
  equity:'已知双方底牌（如 As Ad 对 Kh Kd）和 3–5 张公共牌时，精确计算到河牌的双方胜率和平局率，不使用采样数。输入范围或不足 3 张公共牌时改用模拟估算。',
  board:'3–5 张公共牌。以下为基于牌面纹理的启发式指标，不代表输入双方范围后计算的真实优势。',
  replayer:'单挑场景估算，不是历史记录播放器。底池已含双方本街投入，剩余筹码填我方本次最多可追加量。假设面对单次下注、激进行动使对手弃牌 50%，被跟时用同一对手范围，无后续下注。'
});
function number(value,label,min=0,max=Infinity,integer=false) {
  const n=Number(value);
  if (value == null || !String(value).trim() || !Number.isFinite(n) || n<min || n>max || (integer && !Number.isInteger(n)))
    throw Error(`${label}须为${max<Infinity ? `${min}–${max} 的` : '不小于 '+min+' 的'}${integer?'整数':'数值'}`);
  return n;
}
const pct = x => (x*100).toFixed(1)+'%', bb = x => x.toFixed(2)+' BB';
const stats = (...pairs) => pairs.map(([label,value]) => ({label,value:String(value)}));
const table = (headers,data) => ({headers, rows:data.map((cells,i) => ({key:String(i),cells:cells.map((value,col)=>({col,value}))}))});
const matrix = f => Array.from({length:169},(_,i) => {const key=ref.handKey(Math.floor(i/13),i%13); return {key,...f(key)};});
function calculate(id,v,mev=[]) {
  const n=(k,min,max,int) => number(v[k], (fields[id].find(f=>f.key===k)||{}).label || k,min,max,int);
  if (id==='rankings') {
    const filter=v.rankRange.trim() ? sim.rangeMap(v.rankRange) : null;
    const rows=hands.map((r,i)=>({...r,idx:i,type:ref.getHandType(r.h),count:comboCount(r.h)})).filter(r=>!filter || filter.get(r.h)>0);
    const k=['idx','h','type','count','eq','mw'][v.sort], dir=v.dir===1?1:-1;
    rows.sort((a,b)=>(a[k]>b[k]?1:a[k]<b[k]?-1:0)*dir);
    const t=table(['#','手牌','类型','组合','单挑','对四人'],rows.map((r,i)=>[i+1,r.h+(r.estimated?'*':''),r.type,r.count,r.eq.toFixed(1)+'%',r.mw.toFixed(1)+'%']));
    t.rows.forEach((r,i)=>{ r.cells[4].bar=rows[i].eq; });
    return {table:t};
  }
  if (id==='potodds') {
    const pot=n('poPot'), call=n('poCall'), price=n('ipPot'), eq=n('ipEquity',0,100), m=n('mStack')/n('mBlind',Number.MIN_VALUE);
    const zone=m<1?'盲注压力极高':m<5?'红区：评估推弃范围':m<10?'橙区：推弃为主':m<20?'黄区：激进短码':m<40?'浅筹码：标准策略':'深筹码：完整策略';
    return {stats:stats(['跟注所需胜率',pot+call?pct(call/(pot+call)):'无底池'],['最多可跟',eq===100?'仅受筹码限制':bb(price*eq/(100-eq))],['M 系数',m.toFixed(1)],['M 区间',zone])};
  }
  if (id==='outs') {
    const opt=ref.OUTS_OPTIONS[v.outs], o=opt.outs || n('customOuts',0,47,true);
    return {note:opt.desc,stats:stats(['补牌',o],['转牌命中',pct(o/47)],['到河至少一次',pct(1-(47-o)*(46-o)/(47*46))],['×2 / ×4 近似', o<=10 ? `${2*o}% / ${4*o}%`:'请看精确概率'])};
  }
  if (id==='position') {
    const seats=ref.layouts[v.tableSize?9:6], seat=seats.find(s=>s.id===v.selectedSeat)||seats[0];
    const info=ref.POSITION_INFO[seat.id==='LJ'?'MP1':seat.id];
    return {seats,selectedSeat:seat.id,stats:stats([info.name,info.desc.replace(/<[^>]+>/g,'')])};
  }
  if (id==='pushfold') {
    const depth=[5,8,10,15][v.depth], seat=['btn','co','mp','utg'][v.seat], range=sim.rangeMap(ref.PUSHFOLD_DATA[seat][depth].join(','));
    let count=0; for(const h of range.keys()) count+=comboCount(h);
    return {stats:stats(['全下手牌型',`${range.size} / 169`],['全下组合',`${count} / 1326`]),grid:matrix(h=>({tone:range.has(h)?'push':'none',detail:`${range.has(h)?'全下':'弃牌'} · ${comboCount(h)} 种组合 · 单挑参考 ${hands.find(r=>r.h===h).eq}%`}))};
  }
  if (id==='betting') {
    const pot=n('betPot'), size=pot*n('betPct')/100;
    return {stats:stats(['下注',bb(size)],['被跟后底池',bb(pot+2*size)],['纯诈唬保本弃牌率',pot+size?pct(size/(pot+size)):'—']),sections:ref.sections.betting};
  }
  if (id==='knowledge') {
    const q=v.knowledgeSearch.trim().toLowerCase();
    const sections=ref.sections.knowledge.filter(s=>[s.title,...s.lines].join(' ').toLowerCase().includes(q));
    return {sections,note:q ? `找到 ${sections.length} 个相关知识点` : ''};
  }
  if (id==='ev') {
    const r=ref._calcDecisionEV(n('evPot'),n('evCall'),n('evEquity',0,100),n('evFoldEq',0,100));
    return {stats:stats(['跟注 EV',bb(r.callEV)],['主动下注 EV',bb(r.bluffEV)],['跟注保本胜率',Number.isFinite(r.minEquityPct)?r.minEquityPct.toFixed(1)+'%':'—'])};
  }
  if (id==='board') {
    const cards=sim.boardCards(v.boardInput,3), a=ref._analyzeBoard(cards), attacker=v.aggressor?'对手':'我', defender=v.aggressor?'我':'对手';
    const defense=a.category==='湿润'||a.category==='单色'||(!a.isPaired && a.highCardVal<=10);
    return {cards,stats:stats(['牌面',a.category],['湿润度评分',a.score],['顺子窗口',`${a.oesd} 两头 / ${a.gutshot} 内听`],['同花指标',a.flushDraws],['高牌',a.highCard],['连接度',a.connectedness],['范围优势估计',defense?defender+'（防守方）':attacker+'（进攻方）']),note:defense?'持续下注前先检查防守范围与此牌面的连接，可更多过牌。':'若开池范围保有优势，可考虑小注取值。'};
  }
  if (id==='rangeviz') {
    const a=sim.rangeMap(v.rvHero), b=sim.rangeMap(v.rvVillain), r=ref._calcRangeOverlapStats(a,b);
    return {stats:stats(['A 组合',`${r.heroCombos.toFixed(2)} · ${r.heroPct.toFixed(2)}%`],['B 组合',`${r.villCombos.toFixed(2)} · ${r.villPct.toFixed(2)}%`],['重叠',`${r.sharedCombos.toFixed(2)} · ${r.overlapPct.toFixed(2)}%`]),note:'蓝：仅 A　红：仅 B　紫：重叠　灰：无。百分比以全部 1326 个组合为分母。',grid:matrix(k=>{const x=a.get(k)||0,y=b.get(k)||0;return {tone:x&&y?'both':x?'hero':y?'villain':'none',detail:`A ${x}% · B ${y}%`};})};
  }
  if (id==='spr') {
    const r=ref._calcSPRStrategy(n('sprStack',Number.MIN_VALUE),n('sprPot',Number.MIN_VALUE),['flop','turn','river'][v.street]);
    return {stats:stats(['SPR',r.spr.toFixed(2)+' · '+r.level],['剩余可下注',bb(r.remaining)],['规划尺寸示例',r.sizing]),note:r.strategy.replace(/\*\*/g,'')};
  }
  if (id==='mev') {
    if (!mev.length) throw Error('请至少添加一街');
    const rows=[];
    for (const row of mev) {
      const action=actionKeys[row.action];
      rows.push({action,eq:number(row.eq,'权益',0,100),size:['fold','check'].includes(action)?0:number(row.size,'投入尺寸')});
      if(action==='fold') break;
    }
    const r=ref._calcMultiStreetEV(rows);
    return {stats:stats(['累计 EV',bb(r.cumulative)],['最终匹配底池',bb(r.rows[r.rows.length-1].pot)]),table:table(['街','动作','投入','权益','贡献','累计'],r.rows.map(x=>[mev[x.idx].name,actions[mev[x.idx].action],x.size,x.eq+'%',x.contribution.toFixed(2),x.cumulative.toFixed(2)]))};
  }
  throw Error('未知工具');
}
function replaySpot(v) {
  const [pot,stack,mine,opp]=['rpPot','rpStack','rpMyInvest','rpVillInvest'].map(k=>number(v[k],fields.replayer.find(f=>f.key===k).label));
  if (mine+opp>pot+1e-9 || mine>opp) throw Error('当前池须包含双方本街投入，且轮到我行动时对手投入不能更少');
  return {pot,stack,owed:opp-mine};
}
function replayActions({pot,stack,owed},eq) {
  const call=Math.min(stack,owed), matchedPot=pot-(owed-call), rows=[];
  if (owed) rows.push({name:'弃牌',size:0,ev:0});
  rows.push({name:owed?'跟注':'过牌',size:call,ev:eq*(matchedPot+call)-call});
  const seen=new Set();
  const add=(label,extra)=>{
    const size=Math.min(stack, call+extra);
    if(size<=call || seen.has(size) || (size<stack && extra<owed)) return;
    seen.add(size);
    rows.push({name:size===stack?'全下':label,size,ev:0.5*pot+0.5*(eq*(pot+2*size-owed)-size)});
  };
  const base=pot+call;
  for (const [label,frac] of [['1/3',0.33],['1/2',0.5],['2/3',0.67],['1',1],['1.5',1.5]]) add((owed?'加注 ':'下注 ')+label+' 池',base*frac);
  add('全下',stack-call);
  return rows.sort((a,b)=>b.ev-a.ev);
}
function* calculationJob(id,v) {
  const [heroKey,villKey,boardKey]=sim.scenarios[id];
  const byType=id==='eqdist', replay=id==='replayer';
  const board=sim.boardCards(v[boardKey]), spot=replay?replaySpot(v):null;
  if (id === 'equity' && board.length >= 3) {
    const hero = ref._calcExplicitHand(v[heroKey]), villain = ref._calcExplicitHand(v[villKey]);
    if (hero && villain) {
      const {wins,ties,losses,total} = yield* sim.exactShowdown(hero,villain,board);
      return {stats:stats(['我方胜率',pct(wins/total)],['对手胜率',pct(losses/total)],['平局率',pct(ties/total)],
        ['权益',pct((wins+ties/2)/total)],['胜 / 平 / 负',`${wins} / ${ties} / ${losses}`]),
        note:`精确枚举 ${total} 种河牌结局 · 权益为我方胜率加一半平局率`};
    }
  }
  const samples=number(v[byType?'edSamples':replay?'rpSamples':'eqSamples'],'采样数',byType?20:100,byType?500:replay?2000:5000,true);
  if (replay && !ref._calcExplicitHand(v.rpHand)) throw Error('请输入两张具体底牌，例如 As Kd');
  const rows=yield* sim.simulate({hero:v[heroKey],villain:v[villKey],board,samples,byType});
  if (byType) {
    const d=sim.distribution(rows), low=d.buckets.slice(0,3).reduce((s,n)=>s+n,0), mid=d.buckets.slice(3,6).reduce((s,n)=>s+n,0);
    return {stats:stats(['平均',pct(d.mean)],['中位数',pct(d.median)],['标准差',pct(d.std)],['最低',pct(d.min)],['低于30% / 30–60% / ≥60%',`${low} / ${mid} / ${rows.length-low-mid} 手`]), note:`${rows.length} 个有效手牌类型等权统计，每类 ${samples} 次采样。`,hist:d.buckets.map((n,i)=>({label:`${i*10}–${(i+1)*10}%`,count:n,width:100*n/Math.max(...d.buckets)})),table:table(['前十手牌','胜率','采样'],d.top.map(r=>[r.key,pct(r.equity),samples]))};
  }
  const r=rows[0], result={stats:stats(['权益',pct(r.equity)],['胜 / 平 / 负',`${r.wins} / ${r.ties} / ${r.losses}`],['胜 / 平 / 负频率',[r.wins,r.ties,r.losses].map(x=>pct(x/samples)).join(' / ')]),note:`${samples} 次有效采样 · ${board.length} 张公共牌 · 平局计半池`};
  if(replay) {
    const options=replayActions(spot,r.equity);
    result.stats.push({label:'假设下最高 EV',value:options[0].name});
    result.table=table(['动作','本次追加','净 EV'],options.map(o=>[o.name,bb(o.size),bb(o.ev)]));
    result.note+='。加注比例按跟注后的底池计算；尺寸受有效筹码限制。';
  }
  return result;
}
module.exports={fields,picks,notes,defaults,calculate,calculationJob,actions,streets,replayActions,replaySpot};
