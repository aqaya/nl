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
  const wx = {showModal(opts) { h.dialogs.push(opts.content); opts.success({confirm:h.confirm}); }};
  const math = Object.create(Math); math.random = () => (h.seed+0.5)/0x80000000;
  new Function('Page','require','wx','Math',read('js'))(def => {p=def;},name => name === '../../../lib/service' ? auth : localRequire(name),wx,math);
  p.setData = patch => Object.assign(p.data,patch);
  p.onLoad(); p.onShow();
  const ids = key => p.data.fields.find(f => f.key === key).ids;
  const choose = (key,value) => { assert.ok(ids(key).includes(value)); return p.configure(event({key},String(ids(key).indexOf(value)))); };
  const change = (i,field,value) => p.changeLine(event({i,field},String(value)));
  const action = (i,id) => { const index = p.w.scene.actions.findIndex(a => a.id === id); assert.notEqual(index,-1); change(i,'action',index); };
  const complete = () => { p.onlyLine(event({i:0})); p.applyMix(); assert.equal(p.data.stats.complete,true); };
  return Object.assign(h,{p,ids,choose,change,action,complete,auth});
}

test('原生模板绑定与控制器一致，矩阵、整桌、行动线及连续选牌均可达', () => {
  const {p} = harness(), xml = read('wxml');
  assert.equal(JSON.parse(read('json')).navigationBarTitleText,'范围构建');
  for (const [,handler] of xml.matchAll(/bind(?:tap|change|input)="(\w+)"/g)) assert.equal(typeof p[handler],'function',handler);
  for (const handler of ['configure','modelQuestion','localQuestion','openBoard','pickCard','cancelBoard','randomBoard','confirmBoard','switchStage','loadCell','expression','randomCell','addLine','changeLine','onlyLine','convertPot','removeLine','applyMix','clearMix','review']) assert.match(xml,new RegExp(`bind(?:tap|change|input)="${handler}"`));
  for (const binding of ['players','turns','matrix','mix','stats.byAction','stats.conditional','suit.cards']) assert.ok(xml.includes(`wx:for="{{${binding}}}"`));
  assert.match(xml,/disabled="{{!stats\.complete[^}]*dirty}}"/); assert.match(xml,/class="seat [^"]*item.hero/);
  assert.match(xml,/bindtap="applyMix" disabled="{{!selected.length}}"/);
  assert.match(xml,/item\.chosen/); assert.match(xml,/{{selected.length}}/); assert.match(xml,/wx:if="{{mixed}}"/); assert.match(xml,/bindtap="fullRange"/);
  assert.match(xml,/{{stats.remaining}}/); assert.match(xml,/{{stats.checkWeight}}/); assert.match(xml,/{{comment}}/);
});

test('级联选择过滤 BB 首开；本地 9 人 300BB 河牌展示所有玩家和已发生行动', async () => {
  const h = harness(), {p,choose,ids} = h;
  await choose('hero','bb'); assert.ok(!ids('kind').includes('rfi'));
  await choose('seats',9); assert.equal(ids('hero').length,9);
  await choose('depth',300); await choose('street','river'); await choose('kind','4bet');
  h.seed = 2147483647; await p.localQuestion();
  assert.equal(p.data.scene.seed,h.seed); assert.equal(p.data.source,'本地示例');
  assert.equal(p.data.boardFaces.length,5); assert.equal(p.data.players.length,9);
  assert.equal(p.data.players.filter(s => s.folded).length,7);
  assert.deepEqual(p.data.players.filter(s => s.hero).map(s => s.pos),['bb']);
  assert.deepEqual(p.data.turns.map(g => g.street),['翻前','翻牌','转牌','河牌']);
  assert.equal(p.data.turns.flatMap(g => g.turns).length,p.data.scene.line.length);
  for (const stage of ['entry','node']) {
    p.switchStage(event({stage})); assert.equal(p.data.matrix.length,169);
    assert.deepEqual(p.data.matrix.map(c => c.value),p.w.rows.map(r => +r[stage === 'entry' ? 'entry' : 'weight'].toFixed(3)));
  }
  await choose('seats',6); assert.equal(p.data.scene,null); assert.equal(p.data.matrix.length,0); assert.equal(h.calls.length,0);
});

test('范围表达式和单格多尺度混频，错误尺度不覆盖，清除不算弃牌', async () => {
  const h=harness(), {p,change,action} = h; await p.localQuestion();
  p.expression(event({},'22+,AKs')); p.onlyLine(event({i:0})); action(0,'raise'); change(0,'to',3); change(0,'pct',25);
  p.addLine(); action(1,'raise'); change(1,'to',6); change(1,'pct',30);
  p.addLine(); action(2,'fold'); change(2,'pct',45); p.applyMix();
  const expected=[{action:'raise',pct:25,to:3},{action:'raise',pct:30,to:6},{action:'fold',pct:45}];
  assert.equal(p.data.error,''); assert.deepEqual(p.w.allocation.AA,expected); assert.deepEqual(p.w.allocation.AKs,expected); assert.equal(p.w.allocation.AKo,undefined);
  assert.equal(p.data.stats.byAction.length,3); assert.ok(!p.data.stats.complete && p.data.stats.remaining > 0);
  await p.review(); assert.equal(h.calls.length,0);
  p.loadCell(event({key:'AA'})); assert.equal(p.data.expr,'AA'); assert.deepEqual(p.data.mix.map(m => m.pct),['25','30','45']);
  p.onlyLine(event({i:0})); change(0,'to',10000); p.applyMix(); assert.ok(p.data.error); assert.deepEqual(p.w.allocation.AA,expected);
  p.convertPot(event({i:0})); assert.equal(+p.data.mix[0].to,2.3); p.applyMix(); assert.deepEqual(p.w.allocation.AA,[{action:'raise',to:2.3,pct:100}]);
  p.removeLine(event({i:0})); assert.equal(p.data.mix.length,0); p.clearMix(); assert.equal(p.w.allocation.AA,undefined); assert.deepEqual(p.w.allocation.KK,expected);
  p.randomCell(); assert.ok(p.w.rows.some(r => r.key === p.data.expr && r.weight > 0));
});

test('逐组点选：两手共用策略，下一手混频，跨组不继承、不误覆盖', async () => {
  const {p,change} = harness(); await p.localQuestion();
  const click = key => p.loadCell(event({key}));
  const chosen = () => p.data.matrix.filter(c => c.chosen).map(c => c.key);
  const row = id => p.data.mix.findIndex(m => m.action === id);
  const pure = [{action:'fold',pct:100}];
  assert.equal(p.data.expr,'*'); assert.deepEqual(chosen(),p.w.rows.filter(r => r.weight > 0).map(r => r.key));
  assert.deepEqual(p.data.mix.map(m => m.action),p.w.scene.actions.map(a => a.id));
  click('AA'); click('KK'); assert.deepEqual(chosen(),['AA','KK']);
  p.onlyLine(event({i:row('fold')})); p.applyMix();
  assert.deepEqual(p.w.allocation,{AA:pure,KK:pure}); assert.deepEqual(chosen(),['AA','KK']);
  click('QQ'); assert.deepEqual(chosen(),['QQ']); assert.ok(p.data.mix.every(m => m.pct === ''));
  change(row('fold'),'pct',35); change(row('raise'),'pct',65); change(row('raise'),'to',3); p.applyMix();
  const split = p.w.allocation.QQ; assert.equal(split.length,2); assert.ok(split.some(m => m.action === 'raise' && m.to === 3 && m.pct === 65));
  click('AA'); click('KK'); assert.equal(p.data.mixed,false); assert.deepEqual(p.data.mix.map(m => [m.action,m.pct]),[['fold','100']]);
  click('QQ'); assert.equal(p.data.mixed,true); assert.ok(p.data.mix.every(m => m.pct === '')); p.applyMix(); assert.ok(p.data.error);
  click('AA'); click('KK'); assert.deepEqual(chosen(),['QQ']); assert.equal(p.data.mixed,false); assert.deepEqual(p.data.mix.map(m => [m.action,+m.pct]),split.map(m => [m.action,m.pct]));
  click('QQ'); assert.equal(p.data.expr,''); assert.deepEqual(chosen(),[]); p.clearMix(); assert.ok(p.data.error);
  assert.deepEqual(p.w.allocation,{AA:pure,KK:pure,QQ:split});
});

test('动作草稿跨表达式、增减手牌、随机单选及空选区保留，应用只影响最终选区', async () => {
  const {p,change} = harness(); await p.localQuestion();
  const click = key => p.loadCell(event({key}));
  click('KK'); p.onlyLine(event({i:p.data.mix.findIndex(m => m.action === 'raise')})); change(0,'to',4);
  const draft = structuredClone(p.data.mix);
  p.expression(event({},'QQ+')); assert.deepEqual(p.data.selected,['AA','KK','QQ']);
  click('KK'); assert.deepEqual(p.data.selected,['AA','QQ']);
  p.expression(event({},'invalid')); assert.ok(p.data.error); assert.equal(p.data.selected.length,0);
  p.fullRange(); assert.equal(p.data.expr,'*'); click('QQ'); click('QQ'); assert.equal(p.data.selected.length,0);
  p.applyMix(); assert.ok(p.data.error); assert.deepEqual(p.w.allocation,{});
  p.randomCell(); p.randomCell(); assert.deepEqual(p.data.selected,['AA']); assert.deepEqual(p.data.mix,draft); assert.equal(p.data.dirty,true);
  p.applyMix(); assert.deepEqual(p.w.allocation,{AA:[{action:'raise',to:4,pct:100}]}); assert.equal(p.data.dirty,false);
  click('AA'); assert.deepEqual(p.data.selected,['AA']); click('KK'); assert.equal(p.data.mixed,true);
});

test('街初查看及无权重格不改变节点选区或动作草稿', async () => {
  const {p,choose} = harness(); await choose('street','flop'); await p.localQuestion();
  const key = p.w.rows.find(r => r.weight > 0).key, blocked = p.w.rows.find(r => !r.weight).key;
  p.loadCell(event({key})); p.onlyLine(event({i:0})); const draft = structuredClone(p.data.mix);
  p.loadCell(event({key:blocked})); assert.ok(p.data.error); assert.deepEqual(p.data.selected,[key]);
  p.switchStage(event({stage:'entry'})); p.loadCell(event({key}));
  p.switchStage(event({stage:'node'})); assert.deepEqual(p.data.matrix.filter(c => c.chosen).map(c => c.key),[key]);
  assert.deepEqual(p.data.mix,draft); assert.equal(p.data.dirty,true); assert.deepEqual(p.w.allocation,{});
});

test('过牌后应对以过牌范围为分母，加注比例按应对下注后的底池换算', async () => {
  const h=harness(), {p,choose,change} = h;
  await choose('street','flop'); await choose('hero','bb'); await choose('kind','srp');
  for (h.seed=0;h.seed<100;h.seed++) if (makeScene(p.w.config,h.seed).actions.some(a => a.id === 'check-raise')) break;
  await p.localQuestion(); const {pot,responseBet} = p.data.scene;
  for (const [id,pct] of [['bet',40],['check-call',30],['check-raise',30]]) change(p.data.mix.findIndex(m => m.action === id),'pct',pct);
  const raiseIndex = p.data.mix.findIndex(m => m.action === 'check-raise');
  p.convertPot(event({i:raiseIndex})); assert.equal(+p.data.mix[raiseIndex].to,Math.round(10*(responseBet+0.5*(pot+2*responseBet)))/10);
  p.applyMix(); assert.equal(p.data.stats.complete,true); assert.ok(p.data.stats.checkWeight < p.data.stats.total);
  assert.deepEqual(p.data.stats.byAction.map(r => r.pct),[40,60]); assert.deepEqual(p.data.stats.conditional.map(r => r.pct),[50,50]);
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
  h.answer=() => ({seed:23,focus:'关注开池尺度',board:[]}); await p.modelQuestion(); assert.equal(p.data.focus,'关注开池尺度'); assert.equal(p.data.source,'模型出题');
  h.complete(); const mix = p.w.allocation;
  h.answer=() => { throw Error('额度已用完'); }; await p.review(); assert.match(p.data.error,/额度/); assert.equal(p.data.busy,''); assert.equal(p.w.allocation,mix);
  h.answer=() => ({comment:'试着调整 AKs 的尺度。'}); await p.review(); assert.match(p.data.comment,/AKs/);
  assert.equal(h.calls[1].payload.requestId,h.calls[2].payload.requestId);
  assert.deepEqual(h.calls.map(c => c.route),['range-builder-question','range-builder-review','range-builder-review']);
  h.confirm=false; await p.modelQuestion(); assert.equal(h.calls.length,3);
  h.confirm=true; h.answer=() => ({seed:-1,board:[],focus:'坏题'}); await p.modelQuestion(); assert.equal(p.data.scene.seed,23); assert.equal(p.w.allocation,mix); assert.match(p.data.comment,/AKs/); assert.ok(p.data.error);
  p.loadCell(event({key:'AA'})); p.clearMix(); assert.equal(p.data.comment,'');
  h.auth.session=async () => {throw Error('请先登录');}; await p.modelQuestion(); assert.match(p.data.error,/登录/); assert.equal(h.calls.length,4);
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
    if (scenario === 'edit') p.expression(event({},'AKs'));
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
