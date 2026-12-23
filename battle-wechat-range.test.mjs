import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {readFileSync,existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {createServer} from 'node:http';
const req = createRequire(new URL('./wechat/miniprogram/pages/analysis/index.js', import.meta.url));
const {parseRangeString,comboCount} = req('../../lib/range');
const W = req('../../lib/range-workspace');
const C = req('../../lib/range-charts');
const read = name => readFileSync(new URL(name,import.meta.url),'utf8');
const pageSource = read('./wechat/miniprogram/pages/analysis/index.js');
const template = read('./wechat/miniprogram/pages/analysis/index.wxml');
const evt = (dataset = {},value) => ({currentTarget:{dataset},detail:{value}});
const touch = (i,x,y) => ({...evt({i}),changedTouches:[{clientX:x,clientY:y}]});
function harness(api = async () => ({presets:{}})) {
  let page, modal, measured;
  const scope = {};
  const wx = {showModal:opts => modal=opts,
    createSelectorQuery:() => ({in(){return this;},select(){return this;},boundingClientRect(cb){measured=cb; return this;},exec(){}})};
  new Function('Page','wx','require',pageSource)(o => {page=o;}, wx, name => name === '../../lib/service' ? {api,localSessionState:()=>scope} : req(name));
  page.data=structuredClone(page.data);
  page.setData=function(patch){ for (const [k,v] of Object.entries(patch)) {
    const parts=k.replace(/\[(\d+)\]/g,'.$1').split('.'), prop=parts.pop();
    let obj=this.data; for(const p of parts) obj=obj[p]; obj[prop]=structuredClone(v);
  }};
  page.onLoad();
  return {p:page,rect:() => measured({top:80,left:10,width:260,height:260}), confirm:() => modal.success({confirm:true})};
}
function openTableWithGrid(p, range) {
  p.w.grid = W.rangeFrom(range);
  p.goTab(evt({id:'table'}));
  p.tableOp(evt({op:'pull'}));
}
function deferredReply() { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise,resolve}; }
const macChrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chrome=process.env.CHROME_BIN || (existsSync(macChrome) && macChrome);

test('card faces distinguish the four physical suits without coloring range notation or hidden cards', () => {
  const {cardFace,suitParts}=req('../../lib/suit-text');
  const labels=['A♠','T♣','2♥','K♦'], tones=['black','black','red','red'];
  const faces=['As','Tc','2h','Kd'].map(cardFace);
  assert.deepEqual(faces,labels.map((text,i)=>({text,tone:tones[i]})));
  const message='手牌 A♠T♣ · 公共牌 2♥ K♦ · AKs / 未公开';
  const parts=suitParts(message);
  assert.deepEqual(parts.filter(p=>p.tone),faces);assert.equal(parts.map(p=>p.text).join(''),message);
  const {p}=harness();p.goTab(evt({id:'board'}));assert.equal(p.data.slots[0].label,'选牌');
  for(const {c,label} of p.data.deck) assert.equal(label,cardFace(c).text);
});

test('shared parser: 169 canonical hands, browser shorthand, frequency priority and invalid input', () => {
  assert.equal(new Set(W.HANDS).size,169);
  assert.equal(W.HANDS.reduce((s,h)=>s+comboCount(h),0),1326);
  assert.deepEqual([...parseRangeString('jj+\t10Ts, kak, 5As-A3s:25 A5s:5.8 A4s:0 A3s:111')],
    [['AA',100],['KK',100],['QQ',100],['JJ',100],['A5s',5.8],['A4s',0],['A3s',100]]);
  assert.deepEqual(W.rangeFrom('KAs:100, 1010, 72o:0 AXx AA:.', 'call', 50),{AKs:'call',TT:'call:50','72o':'call:0'});
});

function pick(p,key,id) {
  const options=key==='game' ? p.data.games : p.data.situations;
  const i=options.findIndex(option=>option.id===id);
  assert.notEqual(i,-1,id);
  p.picker(evt({key},String(i)));
}

test('onLoad applies the first UTG opening chart and seeds the independent breakdown', () => {
  const {p}=harness(), expected=W.rangeFrom(C.OPEN_RANGES['6max-100bb'].utg);
  assert.deepEqual(p.scenario(),{game:'6max-100bb',pos:'utg',sit:'open'});
  assert.equal(p.data.seatIdx,0);
  assert.deepEqual(p.w.grid,expected); assert.deepEqual(p.w.table,expected);
  assert.equal(p.data.gridCount,Object.keys(expected).length);
  assert.equal(p.data.tableCount,p.data.gridCount);
});

test('seat buttons and game picker refresh charts, retaining a valid seat or selecting the first', () => {
  const {p}=harness(), seed={...p.w.table};
  const six=['utg','hj','co','btn','sb','bb'], nine=['utg','utg1','mp','lj','hj','co','btn','sb','bb'];
  const check=(game,seats,pos)=>{
    assert.deepEqual(p.data.seats.map(s=>s.id),seats);
    assert.deepEqual(p.scenario(),{game,pos,sit:'open'});
    const expected=W.rangeFrom(C.OPEN_RANGES[game][pos]);
    assert.deepEqual(p.w.grid,expected); assert.equal(p.data.gridCount,Object.keys(expected).length);
    assert.deepEqual(p.w.table,seed);
  };
  p.chooseSeat(evt({id:'hj'})); check('6max-100bb',six,'hj');
  pick(p,'game','9max-100bb'); check('9max-100bb',nine,'hj');
  p.chooseSeat(evt({id:'lj'})); check('9max-100bb',nine,'lj');
  pick(p,'game','6max-50bb'); check('6max-50bb',six,'utg'); // BTN is available but is not first.
  pick(p,'game','hu-100bb'); check('hu-100bb',['btn','bb'],'btn');
  assert.match(p.data.seats[0].label,/BTN\s*\/\s*SB/i);
  p.chooseSeat(evt({id:'bb'})); check('hu-100bb',['btn','bb'],'bb');
});

test('situation picker applies a range, clears an explicit fold and reports a missing chart without changing edits', () => {
  const {p}=harness();
  pick(p,'sit','vsOpen');
  assert.deepEqual(p.w.grid,W.rangeFrom(C.RANGE_DB['6max-100bb'].utg.vsOpen));
  assert.ok(p.data.gridCount>0);
  pick(p,'sit','callOpen'); assert.deepEqual(p.w.grid,{}); assert.equal(p.data.gridCount,0);

  pick(p,'sit','open'); pick(p,'game','9max-100bb'); p.chooseSeat(evt({id:'utg1'}));
  p.setBrush(evt({id:'allin'})); p.paintStart(touch(0,20,90)); p.paintEnd(touch(0,20,90));
  const edited={...p.w.grid}; assert.equal(edited.AA,'allin');
  pick(p,'sit','vsOpen');
  assert.deepEqual(p.scenario(),{game:'9max-100bb',pos:'utg1',sit:'vsOpen'});
  assert.deepEqual(p.w.grid,edited); assert.match(p.data.feedback,/保留|未改|不变/);
});

test('all modes, seats and selectable non-RFI situations resolve using the web HJ/MP rule', () => {
  const {p}=harness(); assert.equal(C.games.length,8); assert.equal(C.situations.length,10);
  for (const {id:game} of C.games) for(const pos of Object.keys(C.OPEN_RANGES[game])) for(const {id:sit} of C.situations) {
    const db=C.RANGE_DB[game]; let expected=db[pos]?.[sit];
    if(sit==='open') expected=C.OPEN_RANGES[game][pos];
    else if(expected===undefined && pos==='hj' && /^(6max|mtt)/.test(game)) expected=db.mp?.[sit];
    p.w.grid={AA:'call'}; p.selectScenario(game,pos,sit);
    assert.deepEqual(p.w.grid,expected===undefined ? {AA:'call'} : W.rangeFrom(expected),`${game}/${pos}/${sit}`);
    if(pos==='bb' && sit==='open') assert.match(p.data.feedback,/没有.*RFI/);
  }
});

test('native matrix: weighted cycle after clear, continuous paint, shrinking rectangle and cancellation', () => {
  const app=harness(), p=app.p, seed={...p.w.table};
  p.clearGrid();
  p.field(evt({key:'weight'},'50')); p.paintStart(touch(0,20,90)); p.paintEnd(touch(0,20,90));
  assert.deepEqual(p.w.grid,{AA:'raise:50'}); assert.deepEqual(p.w.table,seed); assert.equal(p.data.gridCombos,3);
  p.field(evt({key:'weight'},'60')); p.paintStart(touch(0,20,90)); p.paintEnd(touch(0,20,90));
  assert.equal(p.w.grid.AA,'call:60'); assert.deepEqual(p.w.table,seed);
  p.setBrush(evt({id:'allin'})); p.paintStart(touch(1,40,90)); p.paintMove(touch(1,100,90)); app.rect(); p.paintEnd(touch(1,100,90));
  assert.deepEqual(W.HANDS.slice(1,5).map(h=>p.w.grid[h]), Array(4).fill('allin:60'));
  p.rectangle(evt({},true)); p.setBrush(evt({id:'fold'})); p.paintStart(touch(0,20,90)); app.rect();
  p.paintMove(touch(0,80,130)); p.paintMove(touch(0,40,110)); p.paintEnd(touch(0,40,110));
  assert.ok(!p.w.grid.AA && !p.w.grid.AKs); assert.equal(p.w.grid.AQs,'allin:60');
  const prev={...p.w.grid}; p.paintStart(touch(2,60,90)); app.rect(); p.paintCancel(); assert.deepEqual(p.w.grid,prev);
});

test('native toolbox alone exposes the lightweight catalog and all subpackage routes', () => {
  const path='./wechat/miniprogram/pages/toolbox/index';
  const markup=read(path+'.wxml'), catalog=req('../../lib/tool-catalog');
  let toolbox, route;
  new Function('Page','wx','require',read(path+'.js'))(p=>{toolbox=p;},{navigateTo:({url})=>{route=url;}},name=>{
    assert.equal(name,'../../lib/tool-catalog'); return catalog;
  });
  const toolButton=markup.match(/<button\b[^>]*wx:for="{{group.tools}}"[^>]*bindtap="(\w+)"/);
  const labButton=markup.match(/<button\b[^>]*bindtap="(\w+)"[^>]*>进阶计算室/);
  assert.ok(toolButton); assert.ok(labButton);
  assert.match(markup,/wx:for="{{groups}}"/);
  assert.deepEqual(toolbox.data.groups.map(g=>g.title),['入门与翻前','赔率与胜率','下注与决策','范围与复盘']);
  assert.deepEqual(toolbox.data.groups.flatMap(g=>g.tools),catalog); assert.equal(new Set(catalog.map(t=>t.id)).size,17);
  for (const {id} of catalog) {
    toolbox[toolButton[1]](evt({id})); assert.equal(route,['showdown','builder'].includes(id) ? `/tools/pages/${id}/index` : '/tools/pages/index/index?tool='+id);
  }
  toolbox[labButton[1]](); assert.equal(route,'/tools/pages/lab/index');
  assert.doesNotMatch(pageSource+template,/tool-catalog|openTool|openLab|工具箱/);
});

test('independent breakdown editing, blocker/weight order, sync, usage, filtering and neutral reset', () => {
  const {p}=harness(); openTableWithGrid(p,'AA, AKs:50, AKo:25');
  p.w.board=['As','7d','2c','','']; p.render();
  assert.equal(p.data.possible,4); // AA 6-3; AKs 4×.5-1; AKo 12×.25-3
  p.tableOp(evt({op:'all'})); assert.equal(p.data.used,4);
  p.edit(evt({h:'AKs'})); p.editField(evt({key:'raw'},'1')); p.commitEdit(); assert.equal(p.data.used,3.5);
  p.w.board.fill(''); p.render(); assert.equal(p.data.used,9.5);
  p.edit(evt({h:'AKs'})); p.editAction(evt({id:'call'})); p.editField(evt({key:'hand'},'KQs')); p.editField(evt({key:'pct'},'25')); p.commitEdit();
  assert.equal(p.w.table.KQs,'call:25'); assert.equal(W.tableRow(p.w,'KQs').effective,.25); assert.equal(p.w.grid.AKs,'raise:50');
  p.toggleUsed(evt({h:'AA'})); p.tableOp(evt({op:'filter'})); assert.deepEqual(Object.keys(p.w.table).sort(),['AKo','KQs']);
  p.tableOp(evt({op:'push'})); assert.deepEqual(p.w.grid,p.w.table); p.clearGrid(); assert.equal(p.data.tableCount,2);
  p.tableOp(evt({op:'pull'})); assert.equal(p.data.tableCount,0); p.tableOp(evt({op:'reset'})); assert.equal(p.data.tableCount,169); assert.equal(p.data.used,0);
  p.tableOp(evt({op:'push'})); assert.deepEqual(p.w.grid,{}); assert.equal(p.data.tableCount,169);
  p.w.board[0]='As'; p.block(evt({op:'apply'})); assert.equal(p.w.counts.AA,3); p.block(evt({op:'clear'})); assert.deepEqual(p.w.counts,{});
});

test('batch selection/counts respect table membership, hand-specific limits and surviving edits on sync', () => {
  const {p}=harness(); openTableWithGrid(p,'AA, AKs:50, AKo');
  p.toggleBatch(); p.randomBatch(); assert.ok(Object.keys(W.rangeFrom(p.data.batchRange)).every(h=>h in p.w.table));
  p.setData({batchRange:'AKs, AKo, 72o'}); p.applyBatch(evt({op:'select'}));
  p.setData({batchCount:'7',batchRange:''}); p.applyBatch(evt({op:'count'}));
  assert.deepEqual(p.w.counts,{AKs:4,AKo:7}); assert.equal(p.data.used,9);
  delete p.w.grid.AKo; p.tableOp(evt({op:'pull'})); assert.deepEqual(p.w.counts,{AKs:4}); assert.equal(p.data.used,2);
  p.applyBatch(evt({op:'unselect'})); assert.equal(p.data.used,0);
});

test('breakdown shows checked hands across groups, without masking the underlying combo math', () => {
  const {p}=harness(); openTableWithGrid(p,'AA:33.3, AKs, AKo:0');
  p.w.counts.AA=2;
  p.toggleUsed(evt({h:'AA'})); p.toggleUsed(evt({h:'AKo'}));
  function displays(group,key,used,total) {
    p.selectGroup(evt({id:group}));
    assert.equal(p.data.selectedCount,2,'includes the checked zero-frequency hand in another group');
    const row=p.data.rows.find(r=>r.key===key);
    assert.deepEqual([row.displayUsed,row.displayTotal],[used,total],key);
    const underlying=W.tableRow(p.w,key);
    assert.deepEqual([row.effective,row.total],[W.fmt(underlying.effective),W.fmt(underlying.total)],key);
  }
  displays('pair','AA',0.67,2);   // 2 × .333 used; 6 × .333 possible, rounded for display only
  displays('pair','KK',0,0);      // inactive, but still has six theoretical combos
  displays('suited','AKs',0,4);   // active, unchecked
  displays('off','AKo',0,0);      // active, checked, zero weight
  assert.equal(p.data.used,0.67); assert.equal(p.data.possible,6);
  for (const [h,effective,total] of [['AA',0.666,1.998],['KK',6,6],['AKs',4,4]]) {
    const row=W.tableRow(p.w,h);
    assert.ok(Math.abs(row.effective-effective)<1e-10 && Math.abs(row.total-total)<1e-10,h);
  }
  const markup=tabMarkup('table');
  for(const field of ['selectedCount','item.displayUsed','item.displayTotal']) assert.ok(markup.includes(field),field);
});

// Only check the reported number or meaning; the surrounding UI copy can change.
function feedbackCount(p,n) { assert.match(p.data.feedback,new RegExp(`\\b${n}\\b`)); }
function feedbackNoChange(p) { assert.match(p.data.feedback,/\b0\b|无差异|一致|相同|不变|未变|无变化|无需|未改|没有变化/); }

for (const op of ['pull','push']) test(`breakdown ${op} counts action, frequency and membership differences, not source size`, () => {
  const {p}=harness(); openTableWithGrid(p,'AA, KK, AKs:50, QQ, JJ');
  const [source,target]=op==='pull'?['grid','table']:['table','grid'];
  const sync=()=>p.tableOp(evt({op}));
  p.w[source].AA='call'; // same keys and size; only the action changes
  sync(); feedbackCount(p,1); assert.deepEqual(p.w[target],p.w[source]);
  p.w[source].AKs='raise:25'; delete p.w[source].KK; p.w[source].TT='raise';
  sync(); feedbackCount(p,3); assert.deepEqual(p.w[target],p.w[source]);
  sync(); feedbackNoChange(p);
});

test('all, none, filter and reset count changed hands and distinguish repeats', () => {
  const {p}=harness(); openTableWithGrid(p,'AA, AKs, AKo');
  const op=name=>p.tableOp(evt({op:name}));
  p.toggleUsed(evt({h:'AA'})); op('all'); feedbackCount(p,2); assert.equal(p.data.selectedCount,3);
  op('all'); feedbackNoChange(p);
  p.toggleUsed(evt({h:'AKo'})); op('none'); feedbackCount(p,2); assert.equal(p.data.selectedCount,0);
  op('none'); feedbackNoChange(p);
  p.toggleUsed(evt({h:'AKs'})); op('filter'); feedbackCount(p,2); assert.deepEqual(p.w.table,{AKs:'raise'});
  op('filter'); feedbackNoChange(p);
  op('reset'); feedbackCount(p,169); assert.equal(p.data.tableCount,169); assert.equal(p.data.selectedCount,0);
  p.toggleUsed(evt({h:'AA'})); p.w.counts.AA=2; // two edits to one neutral hand
  op('reset'); feedbackCount(p,1); assert.equal(p.data.selectedCount,0); assert.deepEqual(p.w.counts,{});
  op('reset'); feedbackNoChange(p);
});

test('batch feedback counts only changed matches, including after per-hand clamping', () => {
  const {p}=harness(); openTableWithGrid(p,'AA, AKs, AKo'); p.toggleBatch();
  const batch=name=>p.applyBatch(evt({op:name}));
  p.toggleUsed(evt({h:'AA'})); p.setData({batchRange:'AA, AKs, 72o'});
  batch('select'); feedbackCount(p,1); assert.equal(p.data.selectedCount,2);
  batch('select'); feedbackNoChange(p);
  p.setData({batchRange:'',batchCount:'4'}); batch('count'); feedbackCount(p,1); // AKs already defaults to 4
  p.setData({batchCount:'7'}); batch('count'); feedbackCount(p,1); // AKs stays at 4; AA goes to 6
  assert.deepEqual(p.w.counts,{AA:6,AKs:4}); batch('count'); feedbackNoChange(p);
  p.setData({batchRange:'AA, AKo'}); batch('unselect'); feedbackCount(p,1); assert.equal(p.data.selectedCount,1);
  batch('unselect'); feedbackNoChange(p);
  const before=structuredClone(p.w); p.setData({batchRange:'72o'}); batch('select');
  assert.match(p.data.feedback,/未匹配|无匹配|没有.*匹配|匹配.*(?:为空|为零|0)|未命中|不在.*范围/);
  assert.deepEqual(p.w,before);
});

test('board: exact-card conflicts, staged random fills/re-rolls, weighted made hands and dead draws', () => {
  const {p}=harness(); p.goTab(evt({id:'board'})); p.openSlot(evt({i:0})); p.pickCard(evt({c:'As'}));
  p.openSlot(evt({i:4})); p.pickCard(evt({c:'As'})); assert.equal(p.w.board[4],''); p.pickCard(evt({c:'Kh'}));
  p.randomBoard(evt({stage:'flop'})); assert.equal(p.w.board[0],'As'); assert.equal(p.w.board[4],'Kh');
  for(let i=0;i<10;i++){p.randomBoard(evt({stage:'flop'}));p.randomBoard(evt({stage:'turn'}));assert.equal(p.w.board[4],'Kh');assert.equal(new Set(p.w.board).size,5);}
  p.clearBoard(); assert.ok(p.data.metrics.every(m=>m.value==='—'));
  const stats=W.gridStats({AA:'raise:50',KK:'call'},['As','2d','7c']);
  assert.equal(stats.legal,9); assert.equal(stats.weighted,9); assert.equal(stats.stats.set,1.5); assert.equal(stats.stats.made,7.5);
  assert.equal(W.gridStats({AKs:'raise'},['Qs','Js','2h','4c','6d']).stats.draw,0);
});

test('legacy presets read-only projection, owner read/merge/write, empty save, reset, read failure and stale account response',async () => {
  const store={a:{utg:'KQs:50,AA,72o:25',co:'JJ+'},b:{hj:'TT'}}, calls=[]; let owner='a', intercept=null;
  const app=harness(async(route,body)=>{ calls.push({route,body}); if(intercept) return intercept();
    if(route==='prefs-get')return {presets:{...store[owner]}};
    assert.equal(route,'prefs-set');store[owner]={...body.presets};return {ok:true}; }); const p=app.p;
  await p.onShow(); p.loadPreset(evt({id:'utg'})); assert.deepEqual(p.w.grid,{KQs:'raise',AA:'raise'});
  assert.equal(p.data.presets[0].pct,'0.8'); assert.deepEqual(calls.map(c=>c.route),['prefs-get']);
  p.w.grid={AA:'raise',KQs:'raise:50','72o':'raise:25',AKo:'call',JJ:'allin'}; await p.savePreset(evt({id:'utg'})); assert.deepEqual(store.a,{utg:'AA, KQs',co:'JJ+'});
  p.w.grid={AA:'raise:49'};await p.savePreset(evt({id:'utg'}));p.loadPreset(evt({id:'utg'}));assert.deepEqual(p.w.grid,{});
  p.onHide();owner='b';await p.onShow();assert.equal(p.data.presets[0].custom,false);p.resetPresets();app.confirm();await new Promise(r=>setImmediate(r));
  assert.deepEqual(store.b,{});assert.equal(store.a.utg,'');
  const late=deferredReply();intercept=()=>late.promise;const pending=p.readPrefs();p.onHide();intercept=()=>{throw Error('offline');};await p.onShow();
  late.resolve({presets:{utg:'AA'}});await pending;assert.equal(p.data.prefReady,false);assert.equal(p.data.presets[0].custom,false);assert.match(p.data.prefStatus,/默认开池表.*重试/);assert.doesNotMatch(p.data.prefStatus,/offline/);
});

test('breakdown top-70 validates weighted recommendations and ignores late replies after edits', async () => {
  const calls=[]; let reply;
  const {p}=harness(async(route,input)=>{
    if(route==='prefs-get') return {presets:{}};
    calls.push([route,input.kind]); return {text:await reply};
  });
  await p.onShow(); openTableWithGrid(p,'AA, KQs:50');
  reply=JSON.stringify({AA:0,KQs:1,'72o':12}); await p.top70();
  assert.deepEqual(calls,[['ai','recommend']]); assert.deepEqual(p.w.table,{KQs:'raise:50'});
  assert.equal(W.tableRow(p.w,'KQs').effective,1); assert.equal(p.w.used.KQs,true);
  assert.deepEqual(p.w.grid,{AA:'raise',KQs:'raise:50'});
  reply='{"72o":12}'; await p.top70(); assert.equal(W.tableRow(p.w,'KQs').effective,1); assert.match(p.data.feedback,/未改变/);
  const late=deferredReply(); reply=late.promise; const pending=p.top70(); p.tableOp(evt({op:'none'}));
  late.resolve('{"KQs":0}'); await pending;
  assert.deepEqual(p.w.table,{KQs:'raise:50'}); assert.equal(p.data.used,0); assert.equal(p.data.busyAI,false);
});

// Only inspect controls inside the requested tab, including nested conditional blocks.
function tabMarkup(id) {
  let start, depth=0;
  for (const match of template.matchAll(/<\/?block\b[^>]*>/g)) {
    const tag=match[0];
    if (!depth && !new RegExp(`tab\\s*===\\s*'${id}'`).test(tag)) continue;
    if (!depth) start=match.index;
    depth+=tag.startsWith('</') ? -1 : 1;
    if (!depth) return template.slice(start,match.index);
  }
  assert.fail(`No complete WXML block for tab ${id}`);
}

test('default preflop tab contains chart, editable matrix and presets; table and board remain separate', () => {
  const {p}=harness();
  assert.equal(p.data.tab,'preflop');
  assert.deepEqual(p.data.tabs.map(({id,label})=>[id,label]),[
    ['preflop','翻前范围表'],['table','分解表'],['board','牌面分析']
  ]);
  assert.deepEqual(p.data.cells.map(c=>c.h),W.HANDS);
  const preflop=tabMarkup('preflop');
  assert.match(preflop,/wx:for="{{\s*seats\s*}}"/);
  assert.match(preflop,/<button\b(?=[^>]*\bbindtap="chooseSeat")(?=[^>]*\bdata-id="{{\s*item\.id\s*}}")/);
  for (const key of ['game','sit']) {
    assert.match(preflop,new RegExp(`<picker\\b(?=[^>]*\\bdata-key="${key}")(?=[^>]*\\bbindchange="picker")`));
  }
  for (const name of ['paintStart','paintMove','paintEnd','paintCancel','loadPreset','savePreset']) {
    assert.match(preflop,new RegExp(`(?:bind|catch)\\w+="${name}"`));
  }
  assert.match(tabMarkup('table'),/bindtap="top70"/); assert.match(tabMarkup('board'),/bindtap="openSlot"/);
});

test('quick range and natural-language advisor entries are removed from the analysis page', () => {
  const {p}=harness();
  for (const name of ['quickAdd','randomQuick','analyzeNL','setAI']) {
    assert.equal(p[name],undefined,name); assert.doesNotMatch(template,new RegExp(`\\b${name}\\b`));
  }
  assert.doesNotMatch(template,/快速添加|自然语言顾问|data-key="(?:quick|nl)"|checked="{{cloudAI}}"/);
});

test('all native template event bindings resolve to actual Page methods', () => {
  const {p}=harness();
  for(const [,name] of template.matchAll(/\b(?:bind|catch)\w+="(\w+)"/g))assert.equal(typeof p[name],'function',name);
  assert.ok(!template.includes('web-view'));
});

// Exercise the unchanged HTML in a real browser, not a second copy of the chart data.
// Compare all 8 chart families, all non-RFI entries, parser and board math as well as a
// mixed legacy preset loaded through the actual browser buttons.
test('Chrome parity with production chart database, mixed-preset interaction and weighted board statistics', {skip:!chrome && 'set CHROME_BIN',timeout:30000}, async t => {
  const input='JJ+, A5s-A2s:50, K6s:5.8, KAo:90, 22:0, J10s';
  const board=['As','Jh','Ts','7c']; const grid=W.rangeFrom(input); const stats=W.gridStats(grid,board);
  const tables = C.games.flatMap(({id:g})=>Object.keys(C.OPEN_RANGES[g]).flatMap(pos=>C.situations.map(({id:s})=>[g,pos,s,W.lookup(g,pos,s)??null])));
  const expected={tables,range:[...parseRangeString(input)],legal:stats.legal,stats:stats.stats,totals:Object.keys(grid).map(h=>W.tableRow({...W.newWorkspace(),table:grid,board},h).total)};
  const scenario = `try {
    const expected=${JSON.stringify(expected)}, same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
    for(const [g,p,s,want] of expected.tables){const db=RANGE_DB[g];const seat=p==='hj'&&db.hj?.[s]===undefined&&/^(6max|mtt)-/.test(g)?'mp':p;
      const value=s==='open'?OPEN_RANGES[g][p]:db[seat]?.[s];if((value??null)!==want)throw Error([g,p,s].join('/'));}
    if(!same([...parseRangeString(${JSON.stringify(input)})],expected.range))throw Error('range parser');
    setRangeFromString(${JSON.stringify(input)},'raise');const board=${JSON.stringify(board)}, combos=_buildStatsCombos(board);
    if(combos.length!==expected.legal || !same(analyzeCombosVsBoard(combos,board),expected.stats))throw Error('weighted board');
    if(!same(Object.keys(state.range).map(key=>totalCombosForCell({key,action:state.range[key],count:comboCount(key)},board)),expected.totals))throw Error('blocked totals');
    localStorage.setItem(LS_PRESETS_KEY,JSON.stringify({utg:'KQs:50,AA,72o:25'}));document.querySelector('[data-preset=utg]').click();
    if(!same(state.range,{KQs:'raise',AA:'raise'}))throw Error('mixed preset');
    document.body.textContent='range-parity-passed';
  } catch(e){document.body.textContent='range-parity-failed: '+e.message;}`;
  const html=read('./poker-range-analyzer.html').replace('<head>', '<head><meta name="battle-chatgpt-status" content="offline"><script>window.fetch=()=>Promise.reject(Error("offline fixture"));</script>').replace('</body>',`<script>${scenario}</script></body>`);
  const server=createServer((req,res)=>{res.setHeader('Content-Type','text/html;charset=utf-8');res.end(html);});server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(r=>server.close(r)));const profile=await mkdtemp(join(tmpdir(),'wx-range-parity-'));t.after(()=>rm(profile,{recursive:true,force:true,maxRetries:3}));
  const {stdout}=await promisify(execFile)(chrome,['--headless','--disable-gpu','--no-first-run','--disable-background-networking',`--user-data-dir=${profile}`,'--virtual-time-budget=3000','--dump-dom',`http://127.0.0.1:${server.address().port}/`],{timeout:22000,maxBuffer:5<<20});
  assert.equal(stdout.match(/<body[^>]*>(range-parity-[^<]+)<\/body>/)?.[1].trim(),'range-parity-passed');
});
