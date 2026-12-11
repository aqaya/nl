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
const evt = (dataset = {},value) => ({currentTarget:{dataset},detail:{value}});
const touch = (i,x,y) => ({...evt({i}),changedTouches:[{clientX:x,clientY:y}]});
function harness(api = async () => ({presets:{}})) {
  let page, navigation, modal, measured;
  const wx = {navigateTo:({url}) => navigation=url, showModal:opts => modal=opts,
    createSelectorQuery:() => ({in(){return this;},select(){return this;},boundingClientRect(cb){measured=cb; return this;},exec(){}})};
  new Function('Page','wx','require',pageSource)(o => {page=o;}, wx, name => name === '../../lib/service' ? {api} : req(name));
  page.data=structuredClone(page.data);
  page.setData=function(patch){ for (const [k,v] of Object.entries(patch)) {
    const parts=k.replace(/\[(\d+)\]/g,'.$1').split('.'), prop=parts.pop();
    let obj=this.data; for(const p of parts) obj=obj[p]; obj[prop]=structuredClone(v);
  }};
  page.onLoad();
  return {p:page,rect:() => measured({top:80,left:10,width:260,height:260}), confirm:() => modal.success({confirm:true}), get route(){return navigation;}};
}
function deferredReply() { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise,resolve}; }
const macChrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chrome=process.env.CHROME_BIN || (existsSync(macChrome) && macChrome);

test('shared parser: 169 canonical hands, browser shorthand, frequency priority and invalid input', () => {
  assert.equal(new Set(W.HANDS).size,169);
  assert.equal(W.HANDS.reduce((s,h)=>s+comboCount(h),0),1326);
  assert.deepEqual([...parseRangeString('jj+\t10Ts, kak, 5As-A3s:25 A5s:5.8 A4s:0 A3s:111')],
    [['AA',100],['KK',100],['QQ',100],['JJ',100],['A5s',5.8],['A4s',0],['A3s',100]]);
  assert.deepEqual(W.rangeFrom('KAs:100, 1010, 72o:0 AXx AA:.', 'call', 50),{AKs:'call',TT:'call:50','72o':'call:0'});
});

test('all modes, seats and selectable non-RFI situations resolve using the web HJ/MP rule', () => {
  const {p}=harness(); assert.equal(C.games.length,8); assert.equal(C.situations.length,10);
  for (const {id:game} of C.games) for(const pos of Object.keys(C.OPEN_RANGES[game])) for(const {id:sit} of C.situations) {
    const db=C.RANGE_DB[game]; let expected=db[pos]?.[sit];
    if(sit==='open') expected=C.OPEN_RANGES[game][pos];
    else if(expected===undefined && pos==='hj' && /^(6max|mtt)/.test(game)) expected=db.mp?.[sit];
    p.selectScenario(game,pos,sit); p.w.grid={AA:'call'}; p.applyChart();
    assert.deepEqual(p.w.grid,sit==='open'||expected ? W.rangeFrom(expected) : {AA:'call'},`${game}/${pos}/${sit}`);
    if(pos==='bb' && sit==='open') assert.match(p.data.feedback,/没有.*RFI/);
  }
  p.selectScenario('9max-100bb','lj','open'); p.picker(evt({key:'game'},6));
  assert.deepEqual(p.data.seats.map(s=>s.id),['btn','bb']); assert.equal(p.scenario().pos,'btn');
});

test('native matrix: quick add, weighted cycle, continuous paint, shrinking rectangle and cancellation', () => {
  const app=harness(), p=app.p; p.setData({quick:'AA:50,AKs:25,QAo',weight:'60'}); p.quickAdd();
  assert.deepEqual(p.w.table,p.w.grid); assert.equal(p.data.gridCombos,11.2);
  p.paintStart(touch(0,20,90)); p.paintEnd(touch(0,20,90));
  assert.equal(p.w.grid.AA,'call:60'); assert.equal(p.w.table.AA,'raise:50');
  p.setBrush(evt({id:'allin'})); p.paintStart(touch(1,40,90)); p.paintMove(touch(1,100,90)); app.rect(); p.paintEnd(touch(1,100,90));
  assert.deepEqual(W.HANDS.slice(1,5).map(h=>p.w.grid[h]), Array(4).fill('allin:60'));
  p.rectangle(evt({},true)); p.setBrush(evt({id:'fold'})); p.paintStart(touch(0,20,90)); app.rect();
  p.paintMove(touch(0,80,130)); p.paintMove(touch(0,40,110)); p.paintEnd(touch(0,40,110));
  assert.ok(!p.w.grid.AA && !p.w.grid.AKs); assert.equal(p.w.grid.AQs,'allin:60');
  const prev={...p.w.grid}; p.paintStart(touch(2,60,90)); app.rect(); p.paintCancel(); assert.deepEqual(p.w.grid,prev);
  p.randomQuick(); assert.ok(parseRangeString(p.data.quick).size>=4); p.openTools(); assert.equal(app.route,'/tools/pages/index/index?tool=rankings');
});

test('independent breakdown editing, blocker/weight order, sync, usage, filtering and neutral reset', () => {
  const {p}=harness(); p.setData({quick:'AA, AKs:50, AKo:25'}); p.quickAdd();
  p.goTab(evt({id:'table'})); p.w.board=['As','7d','2c','','']; p.render();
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
  const {p}=harness(); p.setData({quick:'AA, AKs:50, AKo'}); p.quickAdd(); p.goTab(evt({id:'table'}));
  p.toggleBatch(); p.randomBatch(); assert.ok(Object.keys(W.rangeFrom(p.data.batchRange)).every(h=>h in p.w.table));
  p.setData({batchRange:'AKs, AKo, 72o'}); p.applyBatch(evt({op:'select'}));
  p.setData({batchCount:'7',batchRange:''}); p.applyBatch(evt({op:'count'}));
  assert.deepEqual(p.w.counts,{AKs:4,AKo:7}); assert.equal(p.data.used,9);
  delete p.w.grid.AKo; p.tableOp(evt({op:'pull'})); assert.deepEqual(p.w.counts,{AKs:4}); assert.equal(p.data.used,2);
  p.applyBatch(evt({op:'unselect'})); assert.equal(p.data.used,0);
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
  late.resolve({presets:{utg:'AA'}});await pending;assert.equal(p.data.prefReady,false);assert.equal(p.data.presets[0].custom,false);assert.match(p.data.prefStatus,/offline/);
});

test('NL and optional AI: local standard RFI, custom mixed range, offline fallback, validated top-70 and late replies', async () => {
  const calls=[]; let reply; const {p}=harness(async(route,input)=>{ if(route==='prefs-get') return {presets:{}}; calls.push(input);return {text:await reply()}; });await p.onShow();
  p.setAI(evt({},true));
  for(const [nl,game,pos] of [['9人 UTG+1 RFI','9max-100bb','utg1'],['MTT 15BB HJ 开池','mtt-15bb','hj'],['HU 25BB 小盲开池','hu-25bb','btn']]) {
    p.setData({nl}); await p.analyzeNL();assert.deepEqual(p.scenario(),{game,pos,sit:'open'});assert.deepEqual(p.w.grid,W.rangeFrom(C.OPEN_RANGES[game][pos]));
  }
  assert.equal(calls.length,0);p.setData({nl:'HU BTN 对手特别紧，开到 4bb'});reply=()=> '```\nAA, KQs:50\n```'; await p.analyzeNL();assert.equal(calls[0].kind,'range');assert.deepEqual(p.w.grid,{AA:'raise',KQs:'raise:50'});
  p.tableOp(evt({op:'pull'}));reply=()=>JSON.stringify({AA:0,KQs:1,'72o':12});await p.top70();assert.equal(calls.at(-1).kind,'recommend');assert.deepEqual(p.w.table,{KQs:'raise:50'});assert.equal(W.tableRow(p.w,'KQs').effective,1); assert.equal(p.w.used.KQs,true);
  reply=()=>'{"72o":12}';await p.top70();assert.equal(W.tableRow(p.w,'KQs').effective,1);assert.match(p.data.feedback,/未改变/);
  const deferred=deferredReply();reply=()=>deferred.promise;const pending=p.top70();p.tableOp(evt({op:'none'}));deferred.resolve('{"KQs":0}');await pending;assert.equal(p.w.table.KQs,'raise:50');
  p.setData({nl:'BTN 加注到五倍'});reply=()=>{throw Error('timeout');};await p.analyzeNL();assert.match(p.data.feedback,/回退/);assert.deepEqual(p.w.grid,W.rangeFrom(C.OPEN_RANGES['hu-25bb'].btn));
});

test('all native template event bindings resolve to actual Page methods', () => {
  const source=read('./wechat/miniprogram/pages/analysis/index.wxml'), {p}=harness();
  for(const [,name] of source.matchAll(/\b(?:bind|catch)\w+="(\w+)"/g))assert.equal(typeof p[name],'function',name);
  assert.ok(!source.includes('web-view'));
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
