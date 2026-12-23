import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const base = new URL('./wechat/miniprogram/tools/pages/builder/',import.meta.url);
const read = ext => readFileSync(new URL('index.'+ext,base),'utf8');
const localRequire = createRequire(new URL('index.js',base));
const {makeScene} = localRequire('../../range-builder-scene');
const event = (dataset={},value) => ({currentTarget:{dataset},detail:{value}});
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Use production workbench + card picker, replacing only platform facilities: no cloud calls.
function harness() {
  let p;
  const h = {tag:'account-a',calls:[],dialogs:[],confirm:true,seed:7};
  const auth = {currentTag:() => h.tag,session:async () => h.tag,api:async (route,payload,account) => {
    h.calls.push({route,payload,account}); assert.equal(account,h.tag); return h.answer(route,payload);
  }};
  h.answer = () => assert.fail('Unexpected model call');
  const wx = {pageScrollTo(opts) { h.scroll=opts.selector; },showModal(opts) { h.dialogs.push(opts.content); opts.success({confirm:h.confirm}); }};
  const math = Object.create(Math); math.random = () => (h.seed+0.5)/0x80000000;
  new Function('Page','require','wx','Math',read('js'))(def => {p=def;},name => name === '../../../lib/service' ? auth : localRequire(name),wx,math);
  p.setData = (patch,done) => { Object.assign(p.data,patch); done?.(); };
  p.onLoad(); p.onShow();
  const ids = key => p.data.fields.find(f => f.key === key).ids;
  const choose = (key,value) => { assert.ok(ids(key).includes(value)); return p.configure(event({key},String(ids(key).indexOf(value)))); };
  const action = action => p.chooseStrategy(event({action}));
  const count = n => p.changeCount(event({},String(n)));
  const batch = action => p.startBatch(event({action}));
  const complete = () => { batch(p.w.scene.actions[0].id); p.toggleAll(); p.applyStrategy(); assert.equal(p.data.stats.complete,true); };
  return Object.assign(h,{p,ids,choose,count,action,batch,complete,auth});
}

test('原生模板绑定与控制器一致，矩阵、整桌、行动线及连续选牌均可达', () => {
  const {p} = harness(), xml = read('wxml');
  assert.equal(JSON.parse(read('json')).navigationBarTitleText,'范围构建');
  for (const [,handler] of xml.matchAll(/bind(?:tap|change|input)="(\w+)"/g)) assert.equal(typeof p[handler],'function',handler);
  for (const handler of ['configure','modelQuestion','localQuestion','openBoard','pickCard','cancelBoard','randomBoard','confirmBoard','switchStage','loadCell','startBatch','toggleAll','cancelStrategy','chooseStrategy','changeCount','stepCount','changeSize','presetSize','applyStrategy','clearStrategy','review']) assert.match(xml,new RegExp(`bind(?:tap|change|input)="${handler}"`));
  for (const binding of ['players','turns','matrix','presets','stats.byAction','stats.conditional','suit.cards']) assert.ok(xml.includes(`wx:for="{{${binding}}}"`));
  assert.match(xml,/disabled="{{!stats\.complete[^}]*dirty}}"/); assert.match(xml,/class="seat [^"]*item.hero/);
  assert.match(xml,/bindtap="applyStrategy" disabled="{{!selected.length \|\| !spec}}"/);
  assert.match(xml,/item\.chosen/); assert.match(xml,/{{selected.length}}/);
  assert.doesNotMatch(xml,/范围表达式|bindinput="expression"|多选手牌|随机一手/);
  assert.match(xml,/class="preset" wx:for="{{presets}}"[\s\S]*data-action="{{item.id}}" bindtap="startBatch"[^>]*>批量分配/);
  assert.match(xml,/id="hand-picker"/); assert.match(xml,/bindtap="toggleAll"/);
  assert.match(xml,/{{stats.remaining}}/); assert.match(xml,/{{stats.checkWeight}}/); assert.match(xml,/{{comment}}/);
});

test('街初和节点共用一屏宽的 13 列矩阵，不横向滚动',()=>{
  const css=read('wxss'), xml=read('wxml');
  assert.doesNotMatch(xml,/scroll-x|横向滚动|matrix-scroll/);
  const grid=css.match(/\.matrix\{([^}]*grid-template-columns[^}]*)\}/)[1];
  assert.match(grid,/repeat\(13,minmax\(0,1fr\)\)/);
  assert.doesNotMatch(grid,/width:\s*\d+r?px/);
});

test('在线练习不可用时提示离线示例，保留原题且不自动重试',async()=>{
  const h=harness(), {p,choose}=h;
  await choose('kind','4bet'); await p.localQuestion(); h.complete();
  const allocation=p.w.allocation;
  h.answer=()=>{throw Object.assign(Error('不支持的训练操作。'),{status:400});};
  for (const method of ['modelQuestion','review']) {
    await p[method]();
    assert.match(p.data.error,/暂不可用.*离线示例/);
    assert.doesNotMatch(p.data.error,/云环境|云函数|部署|poker/);
    assert.equal(p.data.source,'离线示例'); assert.equal(p.w.allocation,allocation); assert.equal(p.data.busy,'');
  }
  assert.deepEqual(h.calls.map(c=>c.route),['range-builder-question','range-builder-review']);
});

test('连接检查不向玩家展示服务诊断或旧版错误原文',async()=>{
  const {p,auth}=harness(), mod={exports:{}}, wx={getStorageSync:()=>null,cloud:{}};
  new Function('module','require','wx',readFileSync(new URL('../../../lib/service.js',base),'utf8'))(mod,()=>({cloudEnv:'test'}),wx);
  Object.assign(auth,mod.exports);
  for (const call of [async()=>{throw {errCode:-504002,errMsg:'Cannot find module private-path'};},
    async()=>({result:{ok:false,status:503,error:'poker 云函数未部署 private-path'}})]) {
    wx.cloud.callFunction=call;
    await p.checkCloud();
    assert.match(p.data.error,/重试/);
    assert.doesNotMatch(p.data.error,/模块|云函数|部署|poker|private-path|504002/);
    assert.equal(p.data.cloudCheck,'');
  }
});

test('BTN 4bet 的开池额和范围与范围分析一致，4bet 预设可改',async()=>{
  const {p,choose}=harness(); await choose('kind','4bet'); await p.localQuestion();
  const first = p.data.scene.line.find(e=>e.action==='raise');
  assert.equal(first.pos,'btn'); assert.equal(first.to,2.5);
  assert.equal(p.data.stats.total,606);
  const cell = key => p.data.matrix.find(c=>c.key===key);
  assert.equal(cell('K8o').label,'12'); assert.ok(!cell('92s').available && !cell('J2o').available);
  p.changePreset(event({action:'raise'},'25'));
  assert.equal(p.data.presets.find(a=>a.id==='raise').to,'25');
});

test('BTN 5bet 本地和模型出题：面对前位 4bet，保留四个合法策略和非空整数范围', async () => {
  for (const seats of [6,9]) for (const depth of [100,150,200,300]) {
    const h = harness(), {p,choose} = h;
    await choose('seats',seats); await choose('depth',depth); await choose('kind','5bet');
    h.answer = (route,request) => {
      assert.equal(route,'range-builder-question');
      assert.deepEqual(request.config,{seats,depth,street:'preflop',hero:'btn',kind:'5bet'});
      return {seed:2147483647,board:[],focus:'面对前位 4bet'};
    };
    for (const method of ['localQuestion','modelQuestion']) {
      await p[method]();
      assert.equal(p.data.error,''); assert.equal(p.data.scene.seed,method === 'localQuestion' ? h.seed : 2147483647);
      const raises = p.data.scene.line.filter(x => x.action === 'raise');
      assert.equal(raises.length,3); assert.equal(raises[1].pos,'btn'); assert.equal(raises[2].pos,raises[0].pos);
      assert.equal(p.data.scene.toCall,raises[2].to-raises[1].to);
      assert.deepEqual(p.data.scene.actions.map(a=>a.id),['fold','call','raise','allin']);
      assert.ok(p.data.stats.total > 0 && Number.isInteger(p.data.stats.total));
      assert.equal(p.data.matrix.length,169); assert.equal(p.data.boardFaces.length,0);
      p.loadCell(event({key:'AA'})); assert.equal(p.data.limit,6);
    }
  }
});

test('当前牌桌仅给在局玩家展示座位，分开合并加注前后的弃牌，公共牌及预览单行显示', async () => {
  const h = harness(), {p,choose} = h;
  await choose('hero','utg'); await choose('kind','rfi'); await p.localQuestion();
  assert.equal(p.data.folded,''); assert.equal(p.data.players.length,6);
  await choose('street','flop'); await choose('kind','4bet');
  h.seed=11; await p.localQuestion();
  assert.deepEqual(p.data.players.map(s=>s.label),['UTG','BTN']);
  assert.equal(p.data.folded,'HJ、CO、SB、BB');
  assert.deepEqual(p.data.turns[0].turns.slice(3,6),['HJ、CO 弃牌','BTN · 加注 至 8 BB · 池 12 BB','SB、BB 弃牌']);
  assert.equal(p.data.scene.line.filter(l=>l.action==='fold').length,4);
  p.openBoard(event({i:2})); assert.equal(p.data.active,2); assert.deepEqual(p.data.draftFaces,p.data.boardFaces);
  const xml=read('wxml'), css=read('wxss');
  assert.match(xml,/wx:if="{{folded}}"[^>]*>{{folded}} 已弃牌/);
  assert.equal(xml.match(/class="board"/g).length,2);
  assert.match(css,/\.board\{[^}]*display:flex;[^}]*flex-wrap:nowrap/);
  assert.match(css,/\.board button\.face\{[^}]*min-width:0/);
});

test('级联选择过滤 BB 首开；9 人 300BB 河牌汇总七个弃牌位置并保留逐街顺序', async () => {
  const h = harness(), {p,choose,ids} = h;
  await choose('hero','bb'); assert.ok(!ids('kind').includes('rfi'));
  await choose('seats',9); assert.equal(ids('hero').length,9);
  await choose('depth',300); await choose('street','river'); await choose('kind','4bet');
  h.seed = 2147483647; await p.localQuestion();
  assert.equal(p.data.scene.seed,h.seed); assert.equal(p.data.source,'离线示例');
  assert.equal(p.data.boardFaces.length,5); assert.equal(p.data.players.length,2);
  assert.equal(p.data.folded,'UTG、UTG+1、MP、HJ、CO、BTN、SB');
  assert.deepEqual(p.data.players.filter(s => s.hero).map(s => s.pos),['bb']);
  assert.deepEqual(p.data.turns.map(g => g.street),['翻前','翻牌','转牌','河牌']);
  assert.deepEqual(p.data.turns[0].turns.filter(t => t.endsWith('弃牌')),['UTG、UTG+1、MP 弃牌','HJ、CO、BTN、SB 弃牌']);
  assert.deepEqual(p.data.turns.map(g => g.turns.length),[8,3,3,0]);
  for (const stage of ['entry','node']) {
    p.switchStage(event({stage})); assert.equal(p.data.matrix.length,169);
    const field = stage === 'entry' ? 'entry' : 'weight';
    assert.deepEqual(p.data.matrix.map(c => c.value),p.w.rows.map(r => +r[field].toFixed(3)));
    assert.deepEqual(p.data.matrix.map(c => c.available),p.w.rows.map(r => Math.round(r[field]) > 0));
    assert.deepEqual(p.data.matrix.map(c => c.label),p.w.rows.map(r => String(Math.round(r[field]) || '')));
  }
  await choose('seats',6); assert.equal(p.data.scene,null); assert.equal(p.data.matrix.length,0); assert.equal(h.calls.length,0);
});

test('点单格打开策略弹窗，读取预置加注额，取消不修改已经应用的分配',async()=>{
  const {p,action,count,choose}=harness(); await choose('kind','3bet'); await p.localQuestion();
  assert.equal(p.data.editing,false);
  p.changePreset(event({action:'raise'},'7.5'));
  p.loadCell(event({key:'AKo'})); assert.equal(p.data.editing,true);
  action('raise'); assert.equal(p.data.to,'7.5'); count(5); p.applyStrategy();
  assert.equal(p.data.editing,false); assert.deepEqual(p.w.allocation.AKo,[{action:'raise',count:5,to:7.5},{action:'fold',count:7}]);
  p.changePreset(event({action:'raise'},'8'));
  p.loadCell(event({key:'AKo'})); assert.equal(p.data.count,'5'); assert.equal(p.data.to,'7.5');
  action('raise'); assert.equal(p.data.to,'8'); count(3); p.cancelStrategy();
  assert.equal(p.data.editing,false); assert.equal(p.data.dirty,false); assert.equal(p.w.allocation.AKo[0].to,7.5);
  p.loadCell(event({key:'AA'})); action('raise'); assert.equal(p.data.to,'8');
});

test('选择跟注和继续组合，计数步进、编辑、清除与错误输入', async () => {
  const h=harness(), {p,count,action} = h; await p.localQuestion();
  assert.deepEqual(p.data.scene.actions.map(a=>a.label),['弃牌','跟注','加注至','全下']);
  assert.doesNotMatch(read('wxml'),/频率|item.pct|100%/);
  p.loadCell(event({key:'AKo'})); action('call'); assert.equal(p.data.count,'12');
  count(6); p.stepCount(event({delta:-1})); p.applyStrategy();
  const label = () => p.data.matrix.find(c => c.key === 'AKo').label;
  assert.equal(label(),'5/12'); assert.deepEqual(p.data.stats.byAction,[{label:'跟注',weight:5},{label:'弃牌',weight:7}]);
  p.loadCell(event({key:'AKo'})); assert.equal(p.data.count,'5');
  for (const invalid of ['','-1','3.2','13']) { count(invalid); p.applyStrategy(); assert.ok(p.data.error); assert.equal(label(),'5/12'); }
  count(5); p.stepCount(event({delta:1})); action('allin'); p.applyStrategy(); assert.equal(label(),'6/12');
  p.loadCell(event({key:'AKo'})); action('fold'); assert.equal(p.data.count,'0'); p.applyStrategy(); assert.equal(label(),'0/12');
  p.loadCell(event({key:'AKo'})); p.clearStrategy(); assert.equal(label(),'12'); assert.equal(p.w.allocation.AKo,undefined);
  await p.review(); assert.equal(h.calls.length,0);
});

test('从预置策略进入矩阵，点选和反选不写入，确认按每手全部组合分配并恢复单击弹窗', async () => {
  const h = harness(), {p,batch,choose} = h;
  await choose('kind','4bet'); await p.localQuestion();
  const click = key => p.loadCell(event({key}));
  p.changePreset(event({action:'raise'},'2.55')); batch('raise'); assert.equal(p.data.batch,null);
  p.changePreset(event({action:'raise'},'25')); batch('raise');
  assert.equal(h.scroll,'#hand-picker'); assert.equal(p.data.batch.to,'25');
  click('AA'); click('AKs'); click('AKo'); click('KK'); click('KK'); click('J2o');
  assert.equal(p.data.editing,false); assert.equal(p.data.total,22);
  assert.deepEqual(p.data.matrix.filter(c => c.chosen).map(c => c.key),['AA','AKs','AKo']);
  assert.deepEqual(p.w.allocation,{}); p.applyStrategy();
  assert.deepEqual(p.w.allocation,{AA:[{action:'raise',count:6,to:25}],AKs:[{action:'raise',count:4,to:25}],AKo:[{action:'raise',count:12,to:25}]});
  assert.equal(p.data.stats.assigned,22); assert.equal(p.data.batch,null); assert.deepEqual(p.data.selected,[]);
  assert.deepEqual(p.data.matrix.filter(c => c.assigned).map(c => c.label),['6/6','4/4','12/12']);
  batch('fold'); click('AA'); p.cancelStrategy(); assert.equal(p.w.allocation.AA[0].action,'raise');
  batch('call'); click('AKs'); p.applyStrategy(); assert.deepEqual(p.w.allocation.AKs,[{action:'call',count:4}]);
  batch('allin'); click('AA'); p.applyStrategy(); assert.deepEqual(p.w.allocation.AA,[{action:'allin',count:6}]);
  click('AKo'); assert.equal(p.data.editing,true); assert.equal(p.data.spec.id,'raise'); assert.equal(p.data.to,'25');
});

test('批量全选只勾选有效格，可反选一手、取消全选和退出，重新出题清除未提交选区', async () => {
  const {p,batch,choose} = harness(); await choose('kind','4bet'); await p.localQuestion();
  p.switchStage(event({stage:'entry'})); batch('fold'); assert.equal(p.data.batch,null);
  p.switchStage(event({stage:'node'})); batch('fold'); p.toggleAll();
  assert.equal(p.data.selected.length,93); assert.equal(p.data.total,606); assert.ok(p.data.allSelected);
  p.toggleAll(); assert.equal(p.data.total,0); assert.equal(p.data.dirty,false);
  p.toggleAll(); p.loadCell(event({key:'AKo'})); assert.equal(p.data.total,594); assert.ok(!p.data.allSelected);
  p.applyStrategy(); assert.equal(p.data.stats.remaining,12); assert.equal(p.w.allocation.AKo,undefined);
  assert.deepEqual(p.w.allocation.AA,[{action:'fold',count:6}]);
  batch('call'); p.toggleAll(); await p.localQuestion(); assert.equal(p.data.batch,null);
  assert.deepEqual(p.data.selected,[]); assert.deepEqual(p.w.allocation,{});
});

test('街初查看及无权重格不改变节点选区或动作草稿', async () => {
  const {p,choose,action} = harness(); await choose('street','flop'); await p.localQuestion();
  const key = p.w.rows.find(r => r.weight > 0).key, blocked = p.w.rows.find(r => !r.weight).key;
  p.loadCell(event({key})); action(p.data.scene.actions[0].id); const draft = p.data.spec;
  p.loadCell(event({key:blocked})); assert.ok(p.data.error); assert.deepEqual(p.data.selected,[key]);
  p.switchStage(event({stage:'entry'})); p.loadCell(event({key})); p.applyStrategy(); assert.ok(p.data.error);
  p.switchStage(event({stage:'node'})); assert.deepEqual(p.data.matrix.filter(c => c.chosen).map(c => c.key),[key]);
  assert.deepEqual(p.data.spec,draft); assert.equal(p.data.dirty,true); assert.deepEqual(p.w.allocation,{});
});

test('过牌后加注按应对下注后的底池换算，剩余组合过牌后弃牌', async () => {
  const h=harness(), {p,choose,action,count} = h;
  await choose('street','flop'); await choose('hero','bb'); await choose('kind','srp');
  for (h.seed=0;h.seed<100;h.seed++) if (makeScene(p.w.config,h.seed).actions.some(a => a.id === 'check-raise')) break;
  await p.localQuestion(); const {pot,responseBet} = p.data.scene;
  const row = p.w.rows.find(r => Math.round(r.weight)>1);
  p.loadCell(event({key:row.key})); action('check-raise'); count(1);
  p.changeSize(event({},'0.5')); p.applyStrategy(); assert.ok(p.data.error); assert.deepEqual(p.w.allocation,{});
  p.presetSize(event({fraction:0.5})); assert.equal(+p.data.to,Math.round(10*(responseBet+0.5*(pot+2*responseBet)))/10);
  p.applyStrategy(); assert.equal(p.data.stats.checkWeight,Math.round(row.weight));
  assert.deepEqual(p.data.stats.conditional.map(r=>r.weight),[1,Math.round(row.weight)-1]);
});

test('连选、取消、随机及确认改牌：只改本街可见牌，保留行动线，作废旧分配和点评', async () => {
  const h=harness(), {p,choose} = h; await choose('street','turn'); await p.localQuestion(); h.complete();
  h.answer=() => ({comment:'上一版点评'}); await p.review();
  const {seed,line,board} = p.data.scene, mix=p.w.allocation;
  const pickFree = () => p.pickCard(event({card:p.data.suits.flatMap(s => s.cards).find(c => !c.selected && !c.disabled).card}));
  p.openBoard(event({i:1})); pickFree(); assert.equal(p.data.active,2); pickFree(); assert.equal(p.data.active,3);
  const other=p.data.draftBoard[0], previous=p.data.draftBoard.slice(); p.pickCard(event({card:other})); assert.deepEqual(p.data.draftBoard,previous);
  p.randomBoard(); assert.equal(new Set(p.data.draftBoard).size,4); p.cancelBoard(); assert.deepEqual(p.data.scene.board,board); assert.equal(p.w.allocation,mix);
  p.openBoard(event()); pickFree(); const edited=p.data.draftBoard.slice();
  h.confirm=false; await p.confirmBoard(); assert.deepEqual(p.data.scene.board,board); assert.equal(p.data.comment,'上一版点评'); assert.equal(p.w.allocation,mix);
  h.confirm=true; await p.confirmBoard(); assert.equal(h.dialogs.length,2); assert.equal(p.data.active,-1); assert.equal(p.data.scene.seed,seed); assert.deepEqual(p.data.scene.line,line); assert.deepEqual(p.data.scene.board,edited);
  assert.deepEqual(p.w.allocation,{}); assert.equal(p.data.comment,''); assert.equal(p.data.stats.assigned,0);
});

test('模型请求经过账号校验；失败保留作答，重试复用 ID，重出失败不冒充成功', async () => {
  const h=harness(),{p}=h;
  h.answer=() => ({seed:23,focus:'关注开池尺度',board:[]}); await p.modelQuestion(); assert.equal(p.data.focus,'关注开池尺度'); assert.equal(p.data.source,'在线练习');
  h.complete(); const mix = p.w.allocation;
  h.answer=() => { throw Object.assign(Error('额度已用完'),{userMessage:'练习额度已用完，请稍后再试。'}); }; await p.review(); assert.match(p.data.error,/额度/); assert.equal(p.data.busy,''); assert.equal(p.w.allocation,mix);
  h.answer=() => ({comment:'试着调整 AKs 的尺度。'}); await p.review(); assert.match(p.data.comment,/AKs/);
  assert.equal(h.calls[1].payload.requestId,h.calls[2].payload.requestId);
  assert.deepEqual(h.calls.map(c => c.route),['range-builder-question','range-builder-review','range-builder-review']);
  h.confirm=false; await p.modelQuestion(); assert.equal(h.calls.length,3);
  h.confirm=true; h.answer=() => ({seed:-1,board:[],focus:'坏题'}); await p.modelQuestion(); assert.equal(p.data.scene.seed,23); assert.equal(p.w.allocation,mix); assert.match(p.data.comment,/AKs/); assert.ok(p.data.error);
  p.loadCell(event({key:'AA'})); p.clearStrategy(); assert.equal(p.data.comment,'');
  h.auth.session=async () => {throw Object.assign(Error('请先登录'),{userMessage:'请先登录。'});}; await p.modelQuestion(); assert.match(p.data.error,/登录/); assert.equal(h.calls.length,4);
});

test('服务端明确要求新编号时，手动重试点评仍沿用原分配', async () => {
  const h=harness(),{p}=h; await p.localQuestion(); h.complete();
  h.answer=()=>{ throw Object.assign(Error('等待额度恢复'),{retry:'new'}); }; await p.review();
  h.answer=()=>({comment:'额度已恢复'}); await p.review();
  assert.notEqual(h.calls[0].payload.requestId,h.calls[1].payload.requestId);
  assert.deepEqual(h.calls[0].payload.allocation,h.calls[1].payload.allocation); assert.equal(p.data.comment,'额度已恢复');
});

test('编辑、切账号、离页、换题均丢弃晚到的成功或失败响应', async () => {
  for (const scenario of ['edit','account','hide','unload','configure','restart','supersede']) {
    const h=harness(),{p}=h; await p.localQuestion(); h.complete(); const reply=deferred(); h.answer=() => reply.promise;
    const pending=p.review(); await tick(); assert.equal(h.calls.length,1);
    await p.review(); assert.equal(h.calls.length,1,'防止重复点击');
    if (scenario === 'account') h.tag='account-b';
    if (scenario === 'edit') { h.batch('call'); p.loadCell(event({key:'AKs'})); }
    if (scenario === 'hide') {p.onHide(); p.onShow();}
    if (scenario === 'unload') p.onUnload();
    if (scenario === 'configure') await h.choose('depth',200);
    if (scenario === 'restart') await p.localQuestion();
    if (scenario === 'supersede') { p.onHide(); p.onShow(); h.answer = () => ({comment:'新点评'}); await p.review(); }
    if (scenario === 'hide' || scenario === 'supersede') reply.reject(Error('过期错误')); else reply.resolve({comment:'过期点评'});
    await pending; assert.equal(p.data.comment,scenario === 'supersede' ? '新点评' : '',scenario); assert.equal(p.data.error,'',scenario);
  }
  const h=harness(),{p}=h, session=deferred(); h.auth.session=() => session.promise;
  const pending=p.modelQuestion(); await tick(); p.onHide(); session.resolve(h.tag); await pending; assert.equal(h.calls.length,0,'离页后不再发付费请求');
});
