import test from 'node:test';
import assert from 'node:assert/strict';
import {OPEN_RANGES} from './wechat/miniprogram/lib/range-charts.js';
import {parseRangeString} from './wechat/miniprogram/lib/range.js';
import {makeScene} from './wechat/cloudfunctions/poker/lib/range-builder-scene.js';
import strategy from './wechat/cloudfunctions/poker/lib/range-builder-strategy.js';

const {buildRange, matchRange, summarize} = strategy;
const ranks = 'AKQJT98765432';
const streets = ['preflop', 'flop', 'turn', 'river'];
const blind = [['sb', 'sb', 0.5], ['bb', 'bb', 1]];
const sampleBoard = ['As', 'Ks', '7d', '4c', '2h'];
function scene({hero = 'bb', seats = 6, depth = 100, board = [], street = streets[[0, 3, 4, 5].indexOf(board.length)],
  pre = [], flop = [], turn = [], river = [], actions = []} = {}) {
  let pot = 0;
  const line = [[...blind, ...pre], flop, turn, river].flatMap((entries, i) => {
    const paid = new Map();
    return entries.map(([pos, action, to = paid.get(pos) || 0]) => {
      pot += to - (paid.get(pos) || 0); paid.set(pos, to);
      return {street: streets[i], pos, action, to, pot};
    });
  });
  return {config: {hero, seats, depth, street, kind: street === 'preflop' ? 'rfi' : 'srp'}, seed: 123,
    board, pot, toCall: 0, players: [], line, actions, responseBet: 0};
}
const weight = (rows, key) => rows.find(r => r.key === key).weight;
const mass = (rows, metric = 'weight') => rows.reduce((n, r) => n + r[metric], 0);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10 * Math.max(1, Math.abs(b)), `${a} != ${b}`);
const srp = [['btn', 'raise', 2.5], ['sb', 'fold'], ['bb', 'call', 2.5]];
const flopCheck = [['bb', 'check'], ['btn', 'check']];
const flopCall = size => [['bb', 'check'], ['btn', 'bet', size], ['bb', 'call', size]];

test('every RFI hand is playable at the unanswered node, in exact matrix order', () => {
  for (const seats of [6, 9]) for (const depth of [100, 150, 200, 300]) {
    const rows = buildRange(scene({hero:'sb', seats, depth, pre:[['utg', 'fold'], ['btn', 'fold']]}));
    assert.equal(rows.length, 169);
    for (let i = 0; i < 13; i++) for (let j = 0; j < 13; j++) {
      const key = i <= j ? ranks[i] + ranks[j] + (i === j ? '' : 's') : ranks[j] + ranks[i] + 'o';
      const n = i === j ? 6 : i < j ? 4 : 12;
      assert.deepEqual(rows[i * 13 + j], {key, legal:n, entry:n, weight:n});
    }
  }
});

test('physical combos exclude exactly current blockers, independently of reach', () => {
  const board = ['As', 'Ad', 'Ah', 'Ac', 'Kd'];
  for (const n of [0, 3, 4, 5]) {
    const rows = buildRange(scene({board:board.slice(0, n), pre:srp}));
    assert.equal(mass(rows, 'legal'), (52 - n) * (51 - n) / 2);
    assert.equal(rows[0].legal, Math.max(0, (4 - Math.min(n, 4)) * (3 - Math.min(n, 4)) / 2));
    assert.ok(rows.every(r => r.weight >= 0 && r.weight <= r.entry && r.entry <= r.legal));
    if (n >= 4) assert.ok(rows.filter(r => r.key.includes('A')).every(r => r.legal === 0 && r.entry === 0));
  }
  const r = buildRange(scene({board:['As', 'Kh', '2d']}));
  assert.equal(r.find(x => x.key === 'AKs').legal, 2);
  assert.equal(r.find(x => x.key === 'AKo').legal, 7);
  assert.throws(() => buildRange(scene({board:['As', 'As', 'Qd']})));
  assert.throws(() => buildRange(scene({board:['as', 'Kh', 'Qd']})));
});

test('每个桌型、位置与深度的 4bet 节点逐格复用范围分析开池表', () => {
  for (const seats of [6,9]) for (const [hero,text] of Object.entries(OPEN_RANGES[`${seats}max-100bb`])) {
    if (hero === 'bb') continue;
    const expected = parseRangeString(text);
    for (const depth of [100,150,200,300]) {
      const hand = makeScene({hero,seats,depth,street:'preflop',kind:'4bet'},depth);
      const rows = buildRange(hand);
      assert.equal(mass(rows,'entry'),1326);
      for (const row of rows) assert.equal(row.weight,expected.has(row.key) ? row.legal : 0,`${seats} ${hero} ${depth} ${row.key}`);
      if (hero === 'btn') {
        assert.equal(mass(rows),606);
        assert.equal(weight(rows,'K8o'),12);
        assert.equal(weight(rows,'J2o'),0);
        assert.equal(weight(rows,'92s'),0);
      }
    }
  }
});

test('首开表延续到翻后，扣除公共牌阻挡且不重新加入表外手牌', () => {
  const rows = buildRange(scene({hero:'btn',board:['Ks','8d','2h'],pre:srp}));
  assert.equal(weight(rows,'K8o'),7);
  assert.equal(weight(rows,'J2o'),0);
  assert.equal(weight(rows,'92s'),0);
});

test('defense accounts for opener, price, action and raise level; posting is not defense', () => {
  const defense = (opener, size, action = 'call') => buildRange(scene({pre:[[opener, 'raise', size],
    ['bb', action, action === 'call' ? size : 3 * size]]}));
  assert.ok(mass(defense('utg', 2.5)) < mass(defense('btn', 2.5)));
  assert.ok(mass(defense('btn', 2)) > mass(defense('btn', 6)));
  assert.ok(mass(defense('btn', 2.5, 'raise')) < mass(defense('btn', 2.5)));
  const faced3bet = buildRange(scene({hero:'bb', pre:[['utg','raise',2.5], ['btn','raise',9], ['bb','call',9]]}));
  assert.ok(mass(faced3bet) < mass(defense('btn', 2.5)));
  const facingOnly = buildRange(scene({pre:[['btn','raise',3]]}));
  assert.equal(mass(facingOnly), 1326);
  const limp = buildRange(scene({pre:[['btn','call',1], ['bb','check']], board:sampleBoard.slice(0,3)}));
  assert.ok(weight(limp, '72o') > 0);
  // A capped all-in call is the same choice as calling to that total.
  assert.deepEqual(buildRange(scene({pre:[['btn','allin',100], ['bb','allin',100]]})),
    buildRange(scene({pre:[['btn','allin',100], ['bb','call',100]]})));
});

test('entry is before current-street hero decisions; prior checks/calls and bet size change the posterior', () => {
  const base = {pre:srp, board:sampleBoard.slice(0,3)};
  const first = buildRange(scene(base));
  assert.ok(first.every(r => r.entry === r.weight));
  const checked = buildRange(scene({...base, flop:flopCall(3).slice(0,2)}));
  assert.deepEqual(checked.map(r => r.entry), first.map(r => r.weight));
  assert.ok(mass(checked) < mass(first));
  const entered = (flop, board = sampleBoard.slice(0,4)) => buildRange(scene({pre:srp, board, flop}));
  const cheap = entered(flopCall(1)), costly = entered(flopCall(8)), passive = entered(flopCheck);
  assert.ok(mass(cheap) > mass(costly));
  assert.notDeepEqual(cheap, passive);
  assert.ok(weight(costly, 'AJo') / weight(passive, 'AJo') > weight(costly, 'QJo') / weight(passive, 'QJo'));
  // Rank blockers for QJs unchanged; spade draw on the flop changes its reach.
  const rainbow = entered(flopCall(3), ['As','Kh','7d','4c']);
  assert.ok(weight(entered(flopCall(3)), 'QJs') > weight(rainbow, 'QJs'));
  assert.ok(cheap.every(r => r.entry === r.weight));
});

test('later streets only remove newly blocked combos from past inference', () => {
  const pre = srp, flop = flopCall(2), turn = [['bb','bet',5], ['btn','call',5]];
  const compute = board => buildRange(scene({board, pre, flop, turn}));
  const river1 = compute(sampleBoard), river2 = compute(['As','Ks','7d','4c','Jh']);
  for (const [i, r] of river1.entries()) {
    if (!/[2J]/.test(r.key)) assert.deepEqual(r, river2[i]);
  }
  const beforeRiver = compute(sampleBoard.slice(0,4));
  for (const [i, r] of river1.entries()) {
    if (!r.key.includes('2')) close(r.entry, beforeRiver[i].weight);
  }
  // Change turn after the flop line, retain unchanged blockers for AK, QQ etc.
  const turn1 = compute(sampleBoard.slice(0,4)), turn2 = compute(['As','Ks','7d','Qd']);
  for (const [i, r] of turn1.entries()) {
    if (!/[4Q]/.test(r.key)) close(r.entry, turn2[i].entry);
  }
  assert.notEqual(weight(turn1,'JTs'), weight(turn2,'JTs'));
  // No peeking at a future board suffix, line suffix, node summary or seed.
  const flopScene = scene({board:sampleBoard.slice(0,3), pre, flop});
  const withFuture = scene({board:sampleBoard, street:'flop', pre, flop, turn});
  assert.deepEqual(buildRange({...withFuture, seed:99, toCall:90, pot:400, players:[{pos:'bb',stack:0}]}), buildRange(flopScene));
});

const opts = (...entries) => ({actions: entries.map(e => typeof e === 'string' ? {id:e} : {id:e[0],min:e[1],max:e[2]})});
const optsFacing = opts('fold', 'call', ['raise',6,99.9], 'allin');
const small = [{key:'QQ',weight:3}, {key:'AKs',weight:2}, {key:'AA',weight:0}];
const part = (action, count, to) => to === undefined ? {action,count} : {action,count,to};

test('策略直接汇总整数组合数，未选的牌不计入弃牌', () => {
  const allocation = {QQ:[part('raise',2,12), part('fold',1)]};
  const s = summarize(optsFacing,small,allocation);
  assert.deepEqual(s,{total:5,assigned:3,remaining:2,complete:false,byAction:[{action:'raise',to:12,weight:2},{action:'fold',weight:1}],checkWeight:0,conditional:[]});
  allocation.AKs = [part('raise',2,17.5)];
  assert.equal(summarize(optsFacing,small,allocation).byAction.length,3);
  allocation.AKs = [part('raise',2,12)];
  assert.equal(summarize(optsFacing,small,allocation).byAction[0].weight,4);
  assert.equal(summarize(optsFacing,small,{}).remaining,5);
});

test('过牌后应对组合只计入一次，不能直接弃牌时剩余组合过牌', () => {
  const first = opts(['bet',1,90],'check-fold','check-call',['check-raise',8,90],'check-allin','allin');
  const s = summarize(first,small,{QQ:[part('bet',2,4),part('check-fold',1)],
    AKs:[part('check-raise',1,20),part('check-fold',1)]});
  assert.equal(s.total,5); assert.equal(s.assigned,5); assert.equal(s.remaining,0); assert.equal(s.complete,true);
  assert.deepEqual(s.byAction,[{action:'bet',to:4,weight:2},{action:'check',weight:3}]);
  assert.equal(s.checkWeight,3);
  assert.deepEqual(s.conditional,[{action:'check-fold',weight:2},{action:'check-raise',to:20,weight:1}]);
  const back = summarize(opts('check',['bet',1,90]),small,{QQ:[part('bet',1,4),part('check',2)]});
  assert.equal(back.checkWeight,2); assert.deepEqual(back.conditional,[]);
});

test('拒绝无效手牌、非法尺度、非整数、旧频率格式和多策略', () => {
  const bad = [null, [], {AA:[]}, {AAs:[]}, {QQ:null}, {QQ:[null]}, {QQ:[{action:'raise',count:3}]},
    {QQ:[part('call',3,3)]}, {QQ:[part('allin',3,100)]}, {QQ:[part('check',3)]}, {QQ:[part('bet',3,12)]},
    {QQ:[part('check-call',3)]}, {QQ:[part('pass',3)]}, {QQ:[part('raise',3,5.9)]}, {QQ:[part('raise',3,100)]},
    {QQ:[part('raise',3,12.01)]}, {QQ:[part('raise',3,'12')]}, {QQ:[part('raise',3,NaN)]},
    {QQ:[part('raise',3,Infinity)]}, {QQ:[part('call',-1)]}, {QQ:[part('fold','3')]},
    {QQ:[part('call',NaN)]}, {QQ:[part('call',Infinity)]}, {QQ:[{action:'call',pct:100}]},
    {QQ:[part('call',1.5),part('fold',1.5)]},{QQ:[part('call',1),part('raise',2,12)]},JSON.parse('{"__proto__":[]}')];
  for (const alloc of bad) assert.throws(() => summarize(optsFacing,small,alloc));
  assert.doesNotThrow(() => summarize(optsFacing,small,{QQ:[part('raise',3,6)],AKs:[part('raise',2,99.9)]}));
  assert.throws(() => summarize(opts('call','fold'),small,{QQ:[part('allin',3)]}));
  assert.throws(() => summarize(opts(['check-raise',10,30]),small,{QQ:[part('check-raise',3,9.9)]}));
});

test('每手牌的分配必须恰好等于该格的到达组数', () => {
  for (const count of [0,1,2,4]) assert.throws(()=>summarize(optsFacing,small,{QQ:[part('call',count)]}));
  assert.throws(()=>summarize(optsFacing,small,{QQ:[part('raise',2,12),part('fold',2)]}));
  assert.equal(summarize(optsFacing, [], {}).complete,false);
});

test('range selector follows matrix order, filters node-zero hands, and fails closed', () => {
  const rows = buildRange(scene());
  rows.find(r => r.key === 'AJs').weight = 0;
  assert.equal(matchRange('*',rows).length,168);
  for (const x of [null,'','   ', ',', 'bogus','22+,oops','AA-72o','AKs-AKo','22s','22+-44']) assert.deepEqual(matchRange(x,rows),[]);
  assert.deepEqual(matchRange('ATs+,22-44,akS',rows), ['AKs','AQs','ATs','44','33','22']);
  assert.deepEqual(matchRange('AKo-A10o，55',rows), ['AKo','AQo','AJo','ATo','55']);
  assert.deepEqual(matchRange('22+',rows),Array.from(ranks, r => r+r));
  assert.deepEqual(matchRange('65s - T9s',rows),['T9s','98s','87s','76s','65s']);
  assert.deepEqual(matchRange('KA',rows),['AKs','AKo']);
  assert.deepEqual(matchRange('AJs',rows),[]);
});
