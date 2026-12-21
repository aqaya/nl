import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import ref from './wechat/miniprogram/tools/reference.js';
import model from './wechat/miniprogram/tools/models.js';
import sim from './wechat/miniprogram/tools/simulation.js';
const path = s => fileURLToPath(new URL(s,import.meta.url));
const load = s => readFileSync(path(s),'utf8');
const toolRoot='./wechat/miniprogram/tools/', pageRoot=toolRoot+'pages/index/index';
const result=(id,patch={},streets)=>model.calculate(id,{...model.defaults(id),...patch},streets);
const metrics=r=>Object.fromEntries(r.stats.map(s=>[s.label,s.value]));
const cells=r=>r.table.rows.map(row=>row.cells.map(c=>c.value));
const finish=job=>{let s; do {s=job.next();} while(!s.done); return s.value;};
const job=(id,patch)=>model.calculationJob(id,{...model.defaults(id),...patch});
const board='2h 3s 7d 8c Th';

test('all 17 source tools and native inputs extracted, reference reproducible, no browser/transport runtime',()=>{
  execFileSync(process.execPath,[path('./wechat/build-tools.mjs'),'--check']);
  const html=load('./poker-range-analyzer.html');
  const expected=[...html.matchAll(/<button\b[^>]*\bdata-tool="([a-z]+)"[^>]*>/g)].map(m=>m[1]);
  assert.deepEqual(ref.tools.map(t=>t.id),expected); assert.equal(expected.length,17);
  const ui=load(pageRoot+'.wxml'); assert.doesNotMatch(ui,/<(?:web-view|div|select|table|canvas)\b/);
  for(const name of ['reference','models','simulation','pages/index/index','estimates']) {
    assert.doesNotMatch(load(toolRoot+name+'.js'),/\bdocument\.|\bwindow\.|innerHTML|wx\.request|localStorage|process\.env|apiKey|benchmark/i);
  }
  assert.deepEqual(model.fields.equity.map(f=>f.key),['eqHero','eqVillain','eqBoard','eqSamples']);
  for(const [tool,fields] of Object.entries(model.fields)) {
    for(const f of fields.filter(f=>f.type==='text' && f.key!=='knowledgeSearch')) {
      assert.ok(f.random.length,`${tool}.${f.key} random button`);
      for(const opt of f.random) {
        const value=sim.randomValue(tool,model.defaults(tool),f.key,opt.kind,opt.count);
        if(opt.kind==='board') assert.equal(sim.boardCards(value).length,opt.count);
        if(opt.kind==='hand') assert.equal(sim.combos(value,[]).length,1);
        if(opt.kind==='range') assert.ok(sim.rangeMap(value).size);
      }
    }
  }
});

test('rankings: 169 distinct hands, 1326 combos, preserved web figures, estimates labeled, both sort directions and filter',()=>{
  const rows=cells(result('rankings')), keys=rows.map(r=>r[1].replace('*',''));
  assert.equal(new Set(keys).size,169); assert.equal(rows.reduce((s,r)=>s+r[3],0),1326);
  assert.equal(rows.filter(r=>r[1].includes('*')).length,17);
  for(const key of new Set(ref.HAND_DATA.map(h=>h.h))) {
    const web=ref.HAND_DATA.find(r=>r.h===key), row=rows[keys.indexOf(key)];
    assert.deepEqual(row.slice(4),[web.eq.toFixed(1)+'%',web.mw.toFixed(1)+'%']);
  }
  assert.deepEqual(cells(result('rankings',{rankRange:'QQ+, AKs:0',dir:1})).map(r=>r[1]),['QQ','KK','AA']);
  assert.equal(cells(result('rankings',{sort:3}))[0][3],12);
});

test('pot odds, inverse price, M, outs presets and custom exact probabilities',()=>{
  assert.deepEqual(Object.values(metrics(result('potodds',{poPot:'30',poCall:'10',ipPot:'30',ipEquity:'25',mStack:'600',mBlind:'30'}))).slice(0,3),['25.0%','10.00 BB','20.0']);
  assert.match(metrics(result('potodds',{ipEquity:'100'}))['最多可跟'],/筹码/);
  assert.throws(()=>result('potodds',{mBlind:'0'}));
  assert.equal(ref.OUTS_OPTIONS.length,12);
  for(let i=0;i<11;i++) assert.equal(metrics(result('outs',{outs:i}))['补牌'],String(ref.OUTS_OPTIONS[i].outs));
  const flush=metrics(result('outs',{outs:11,customOuts:'9'}));
  assert.equal(flush['转牌命中'],'19.1%'); assert.equal(flush['到河至少一次'],'35.0%');
  assert.throws(()=>result('outs',{outs:11,customOuts:'48'}));
});

test('both position layouts, every seat description and all 16 web push/fold charts',()=>{
  for(const tableSize of [0,1]) {
    const {seats}=result('position',{tableSize}); assert.equal(seats.length,tableSize?9:6);
    const clockwise = s => (Math.atan2(s.x-50,50-s.y)+2*Math.PI)%(2*Math.PI);
    assert.deepEqual([...seats].sort((a,b)=>clockwise(a)-clockwise(b)).map(s=>s.id),tableSize
      ? ['BTN','SB','BB','UTG','UTG1','MP','LJ','HJ','CO'] : ['BTN','SB','BB','UTG','MP','CO']);
    for(const seat of seats) {
      const r=result('position',{tableSize,selectedSeat:seat.id}), source=ref.POSITION_INFO[seat.id==='LJ'?'MP1':seat.id];
      assert.equal(r.stats[0].value,source.desc.replace(/<[^>]+>/g,''));
    }
  }
  for(let seat=0;seat<4;seat++) for(let depth=0;depth<4;depth++) {
    const {grid}=result('pushfold',{seat,depth});
    const map=sim.rangeMap(ref.PUSHFOLD_DATA[['btn','co','mp','utg'][seat]][[5,8,10,15][depth]].join(','));
    assert.equal(grid.length,169); assert.deepEqual(new Set(grid.filter(c=>c.tone==='push').map(c=>c.key)),new Set(map.keys()));
  }
});

test('bet sizing and all six scenarios',()=>{
  const r=result('betting',{betPot:'20',betPct:'50'}); assert.equal(r.sections.length,6);
  assert.deepEqual(Object.values(metrics(r)),['10.00 BB','40.00 BB','33.3%']);
});

test('基础知识按入门顺序展示，能搜索规则、完整牌例和进阶知识',()=>{
  const {sections}=result('knowledge');
  const search=knowledgeSearch=>result('knowledge',{knowledgeSearch}).sections;
  assert.ok(sections.slice(0,8).every((s,i)=>s.title.startsWith(`${i+1} · `)));
  assert.match(sections[0].lines.join(' '),/0、1 或 2 张底牌/);
  assert.match(search('preflop')[0].lines.join(' '),/翻牌.*转牌.*河牌/);
  assert.match(search('跟注（Call）')[0].lines.join(' '),/再补 4/);
  assert.equal(search('牌型排名')[0].lines.length,10);
  assert.match(search('跟着打一手')[0].lines.join(' '),/K 踢脚.*净赢 20/);
  assert.match(search('边池')[0].lines.join(' '),/主池/);
  assert.match(search('翻牌：先看')[0].lines[0],/A♠ 7♦ 2♣/);
  assert.match(search('底牌分布')[0].lines.join(' '),/936/);
  assert.equal(search('9♥8♥').length,1);
});

test('EV thresholds, board classes/aggressor, weighted overlap/colors, SPR tiers and streets',()=>{
  assert.equal(metrics(result('ev',{evPot:'30',evCall:'10',evEquity:'25'}))['跟注 EV'],'0.00 BB');
  assert.equal(metrics(result('ev',{evPot:'20',evCall:'10',evEquity:'0',evFoldEq:'40'}))['主动下注 EV'],'2.00 BB');
  for(const [cards,type] of [['Ac7d2h','干燥'],['4c4s5d','配对'],['AhKhTh','单色'],['8h7h6s','湿润']]) {
    const r=metrics(result('board',{boardInput:cards})), v=metrics(result('board',{boardInput:cards,aggressor:1}));
    assert.equal(r['牌面'],type); assert.notEqual(r['范围优势估计'],v['范围优势估计']);
  }
  assert.throws(()=>result('board',{boardInput:'Ac Ac 3c'}),/重复/);
  assert.throws(()=>result('board',{boardInput:'Ac 3c'}),/3–5/);
  const viz=result('rangeviz',{rvHero:'AA:50, AKs',rvVillain:'AA:25, KK'}), lookup=k=>viz.grid.find(c=>c.key===k).tone;
  assert.equal(viz.grid.length,169); assert.deepEqual(['AA','AKs','KK','32o'].map(lookup),['both','hero','villain','none']);
  assert.deepEqual(Object.values(metrics(viz)),['7.00 · 0.53%','7.50 · 0.57%','1.50 · 0.11%']);
  for(const [stack,level] of [[1,'极低'],[30,'低'],[75,'中'],[120,'高'],[180,'极高']]) assert.ok(metrics(result('spr',{sprPot:'10',sprStack:String(stack)})).SPR.endsWith(level));
  assert.match(result('spr',{street:1}).note,/转牌/); assert.match(result('spr',{street:2}).note,/河牌/); assert.throws(()=>result('spr',{sprPot:'0'}));
});

test('multi-street EV conserves matched pot, overrides check size, fold ends route',()=>{
  const rows=[{name:'翻前',action:2,size:'5',eq:'50'},{name:'翻牌',action:1,size:'5',eq:'60'},{name:'转牌',action:0,size:'100',eq:'75'}];
  assert.equal(metrics(result('mev',{},rows.slice(0,2)))['累计 EV'],'2.00 BB');
  const r=result('mev',{},rows); assert.deepEqual(cells(r)[2],['转牌','过牌',0,'75%','3.00','5.00']);
  rows[1].action=4; assert.equal(cells(result('mev',{},rows)).length,2); assert.equal(metrics(result('mev',{},rows))['累计 EV'],'-5.00 BB');
  assert.throws(()=>result('mev',{},[]));
});

test('range weights, dead cards, strict validation, no compatible pair, random regenerations stay legal',()=>{
  assert.equal(sim.combos('AA:25, AKs:50',['As']).length,6);
  assert.deepEqual(sim.boardCards('10Hqd, 3s'),['Th','Qd','3s']);
  for(const bad of ['Ax ?','AsZz','As As','AsKsQc4s3h2c']) assert.throws(()=>sim.boardCards(bad));
  for(const bad of ['','AA:101','foo','KK,AA:.','AA:-1']) assert.throws(()=>sim.rangeMap(bad));
  for(const bad of [{eqHero:'AcAc'},{eqHero:'AsAc',eqBoard:'As'},{eqHero:'AsKs',eqVillain:'AsKs'},{eqHero:'AA:0'},{eqSamples:'99'},{eqSamples:'5001'},{eqSamples:'200.5'}]) assert.throws(()=>finish(job('equity',bad)));
  for(let i=0;i<25;i++) {
    let v={...model.defaults('equity'),eqHero:'As Ad',eqVillain:'AA'};
    const b=sim.boardCards(sim.randomValue('equity',v,'eqBoard','board',5));
    assert.ok(b.every(c=>c[0]!=='A')); v.eqBoard=b.join(' ');
    const h=ref._calcExplicitHand(sim.randomValue('equity',v,'eqHero','hand',0)); assert.ok(!h.some(c=>b.includes(c)));
    assert.ok(sim.combos('AA',b.concat(h)).length);
  }
});

test('equity runs to five cards; known river equities 100%, 0%, and split pot 50%',()=>{
  for(const [hero,villain,b,e] of [['AsAd','KsKd',board,'100.0%'],['KsKd','AsAd',board,'0.0%'],['2c3c','4s5d','Ah Kh Qh Jh Th','50.0%']]) {
    const r=finish(job('equity',{eqHero:hero,eqVillain:villain,eqBoard:b,eqSamples:'100'})); assert.equal(metrics(r)['权益'],e);
  }
  const r=finish(job('equity',{eqBoard:'',eqSamples:'100'}));
  assert.equal(metrics(r)['胜 / 平 / 负'].split(' / ').map(Number).reduce((s,n)=>s+n,0),100);
});

test('固定双方底牌按无序公共牌精算；不依赖抽样或采样数', t => {
  t.mock.method(Math,'random',()=>assert.fail('精算不应抽样'));
  const run=(board,hero='As Ad',villain='Kh Kd')=>finish(ref.exactShowdown(hero.split(' '),villain.split(' '),sim.boardCards(board)));
  assert.deepEqual(run('2s 3h 7d 9c'),{wins:42,losses:2,ties:0,total:44});
  const flop=run('2s 3h 7d'); assert.equal(flop.total,990);
  assert.equal(flop.wins + flop.losses + flop.ties,990);
  assert.deepEqual(run('2s 3h 7d','Kh Kd','As Ad'),{...flop,wins:flop.losses,losses:flop.wins});
  assert.equal(run('Ah Kh Qh Jh Th','2s 3s','4d 5d').ties,1);
  for(const [h,v] of [['As As','Kh Kd'],['As Ad','As Kd'],['2s Ad','Kh Kd']]) assert.throws(()=>run('2s 3h 7d',h,v),/重复/);
});

test('legal-pair Monte Carlo weights account for both blockers and fractional frequencies',t=>{
  let seed=127; t.mock.method(Math,'random',()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296));
  const [r]=finish(sim.simulate({hero:'AA:50, KK',villain:'AA',board:board.split(' '),samples:2400}));
  // 6*0.5 disjoint AA/AA pairs tie, 36 KK/AA pairs lose.
  assert.equal(r.wins,0); assert.ok(Math.abs(r.ties/r.samples-1/13)<0.025);
});

test('equity distribution: equal per-class sampling, mean/median/deviation, all 10 buckets and ranked top types',()=>{
  const r=finish(job('eqdist',{edHero:'AA:1,22',edVillain:'KK',edBoard:'3c 5s 7d 8c Th',edSamples:'20'}));
  const m=metrics(r); assert.deepEqual([m['平均'],m['中位数'],m['标准差'],m['最低']],['50.0%','50.0%','50.0%','0.0%']);
  assert.deepEqual(r.hist.map(b=>b.count),[1,0,0,0,0,0,0,0,0,1]); assert.deepEqual(cells(r),[['AA','100.0%',20],['22','0.0%',20]]);
  assert.throws(()=>finish(job('eqdist',{edSamples:'501'})));
});

test('scenario replayer honors both investments, limits sizes/uncalled money, ranks actions by incremental EV',()=>{
  const r=finish(job('replayer',{rpHand:'AsAd',rpVillRange:'KsKd',rpBoard:board,rpSamples:'100',rpPot:'30',rpMyInvest:'5',rpVillInvest:'15',rpStack:'25'}));
  const actions=cells(r); assert.equal(metrics(r)['权益'],'100.0%');
  assert.deepEqual(actions.find(a=>a[0]==='跟注'),['跟注','10.00 BB','30.00 BB']);
  assert.equal(actions[0][0],'全下'); assert.equal(actions[0][2],'37.50 BB');
  const facing=model.replayActions({pot:40,stack:5,owed:20},0.5); assert.equal(facing.find(r=>r.name==='跟注').ev,10);
  const open=model.replayActions({pot:20,stack:60,owed:0},0.5); assert.equal(open.find(r=>r.name==='过牌').ev,10); assert.equal(open.find(r=>r.name==='全下').size,60);
  assert.throws(()=>finish(job('replayer',{rpHand:'AA'})),/具体/); assert.throws(()=>finish(job('replayer',{rpPot:'5'})),/本街/);
});

function pageHarness(t) {
  const require=createRequire(import.meta.url), def={};
  globalThis.Page=config=>Object.assign(def,config);
  try { const file=path(pageRoot+'.js'); delete require.cache[file]; require(file); } finally { delete globalThis.Page; }
  const instance={...def,data:structuredClone(def.data),setData(patch){
    for(const [key,value] of Object.entries(patch)) {
      if(key.includes('.')) {const [a,b]=key.split('.');this.data[a][b]=value;} else this.data[key]=value;
    }
  }};
  const scheduled=[];
  t.mock.method(globalThis,'setTimeout',fn=>{scheduled.push(fn);return scheduled.length;});
  t.mock.method(globalThis,'clearTimeout',()=>{}); // intentionally deliver old callbacks, even after clearTimeout
  return {p:instance,scheduled};
}
const ev=(ds={},value='')=>({currentTarget:{dataset:ds},detail:{value}});
test('native controller: all deep links, picker, pagination, random, matrix/seat taps, editable streets, template handlers',t=>{
  const {p}=pageHarness(t);
  for(const binding of load(pageRoot+'.wxml').matchAll(/bind(?:input|change|tap)="(\w+)"/g)) assert.equal(typeof p[binding[1]],'function',binding[1]);
  for(const {id} of ref.tools.filter(t => !['showdown','builder'].includes(t.id))) { p.onLoad({tool:id}); assert.equal(p.data.tool,id); assert.equal(p.data.error,''); }
  p.onLoad({tool:'typo'}); assert.equal(p.data.tool,'knowledge');
  p.selectTool('rankings'); assert.equal(p.data.result.table.rows.length,25);
  p.rankPage(ev({delta:1})); assert.equal(p.data.result.table.rows[0].cells[0].value,26);
  p.input(ev({key:'rankRange'},'AA')); assert.equal(p.data.result.table.rows.length,1);
  p.selectTool('position'); p.choice(ev({key:'tableSize'},'1')); p.seat(ev({id:'LJ'})); assert.equal(p.data.result.selectedSeat,'LJ');
  p.selectTool('rangeviz'); p.cell(ev({i:0})); assert.match(p.data.detail,/AA · A/);
  p.selectTool('board'); p.random(ev({key:'boardInput',kind:'board',count:5})); assert.equal(p.data.result.cards.length,5);
  p.selectTool('mev'); p.editStreet(ev({i:1,key:'eq'},'65')); p.removeStreet(ev({i:2})); p.addStreet(); assert.equal(p.data.mev.length,4); assert.equal(p.data.mev[1].eq,'65');
  p.changeTool(ev({},String(ref.tools.findIndex(t=>t.id==='rankings')))); assert.equal(p.data.values.rankRange,'AA');
});

test('标准工具切换菜单进入精算页，保留原工具；精算深链直接打开专页',()=>{
  const routes=[]; let p;
  const wx={navigateTo:({url})=>routes.push(['push',url]),redirectTo:({url})=>routes.push(['replace',url])};
  new Function('Page','require','wx',load(pageRoot+'.js'))(config=>{p=config;},createRequire(path(pageRoot+'.js')),wx);
  p.setData=patch=>Object.assign(p.data,patch);
  p.onLoad({tool:'equity'});
  p.changeTool(ev({},String(ref.tools.findIndex(t=>t.id==='showdown'))));
  assert.equal(p.data.tool,'equity');
  p.onLoad({tool:'showdown'});
  assert.deepEqual(routes,[['push','/tools/pages/showdown/index'],['replace','/tools/pages/showdown/index']]);
  p.changeTool(ev({},String(ref.tools.findIndex(t=>t.id==='builder')))); p.onLoad({tool:'builder'});
  assert.deepEqual(routes.slice(2),[['push','/tools/pages/builder/index'],['replace','/tools/pages/builder/index']]);
});

test('card ink is display-only for boards, mixed knowledge prose and explicit eqdist hands',t=>{
  const {p,scheduled}=pageHarness(t);
  const write=(key,value)=>p.input(ev({key},value));
  p.onLoad({tool:'board'}); write('boardInput','10hAdKs2c');
  assert.equal(p.data.values.boardInput,'10hAdKs2c');
  assert.deepEqual(p.data.result.cards,[{text:'T♥',tone:'red'},{text:'A♦',tone:'red'},{text:'K♠',tone:'black'},{text:'2♣',tone:'black'}]);

  p.selectTool('knowledge'); write('knowledgeSearch','9♥8♥');
  const [section]=p.data.result.sections;
  assert.deepEqual(section.lineParts[1].filter(p=>p.tone).map(p=>[p.text,p.tone]),
    [['9♥','red'],['8♥','red'],['7♥','red'],['6♥','red'],['K♣','black']]);
  assert.equal(section.lineParts[1].map(p=>p.text).join(''),section.lines[1]);

  p.selectTool('eqdist'); write('edVillain','QQ'); write('edBoard',board); write('edSamples','20');
  const top=hand=>{write('edHero',hand);p.run();while(scheduled.length) scheduled.shift()();return p.data.result.table.rows[0].cells[0];};
  assert.deepEqual(top('AsKd'),{col:0,value:'AsKd',parts:[{text:'A♠',tone:'black'},{text:' ',tone:''},{text:'K♦',tone:'red'}]});
  assert.equal(p.data.values.edHero,'AsKd');
  assert.deepEqual(top('AKs'),{col:0,value:'AKs'});
});

test('chunk scheduler yields; edits, navigation, cancel, hide and unload invalidate in-flight jobs',t=>{
  const {p,scheduled}=pageHarness(t); let now=0; t.mock.method(Date,'now',()=>++now);
  p.onLoad({tool:'equity'}); p.input(ev({key:'eqSamples'},'5000'));
  for(const stop of [()=>p.input(ev({key:'eqHero'},'AA')),()=>p.selectTool('spr'),()=>p.cancel(),()=>p.onHide(),()=>p.onUnload()]) {
    p.selectTool('equity'); p.run(); scheduled.shift()(); assert.ok(p.data.busy); assert.equal(scheduled.length,1);
    stop(); const before=structuredClone(p.data); scheduled.shift()(); assert.deepEqual(p.data,before); assert.equal(scheduled.length,0);
  }
  p.selectTool('equity'); p.input(ev({key:'eqHero'},'AsAd')); p.input(ev({key:'eqVillain'},'KsKd')); p.input(ev({key:'eqBoard'},board)); p.input(ev({key:'eqSamples'},'100'));
  p.run(); while(scheduled.length) scheduled.shift()(); assert.equal(p.data.busy,false); assert.equal(metrics(p.data.result)['权益'],'100.0%');
});
