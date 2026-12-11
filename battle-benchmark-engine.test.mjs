import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the actual inline implementation, without a DOM, network or arena singleton.
const html = readFileSync(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8');
function declaration(name) {
  const start = html.indexOf(`\nfunction ${name}(`) + 1;
  assert.ok(start > 0, `missing ${name}`);
  const lineEnd = html.indexOf('\n', start);
  const end = html[lineEnd - 1] === '}' ? lineEnd : html.indexOf('\n}', lineEnd) + 2;
  return html.slice(start, end);
}
function generator(seed) {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**32);
}
const math = Object.assign(Object.create(Math), {random: generator(420)});
const api = ['bmMakeSchedule','bmCreateHand','bmObservation','bmApply'];
const engine = vm.runInNewContext([
  ...['AB_RANK_ORDER','AB_SUITS','abBB'].map(name => html.match(new RegExp(`^const ${name} = [^;]+;`, 'm'))[0]),
  ...['abBuildDeck','abShuffle','abRankIndex','abSuit','abEval5','_abPartialHandDesc','abBestHandFrom7','_calcBattleSidePots',
    'bmRetryableError','bmPay','bmStackSnapshot','bmPrices','bmSettle','bmAdvance', ...api].map(declaration),
  `({${api.join(',')}})`,
].join('\n'), {Math: math});
const {bmMakeSchedule, bmCreateHand, bmObservation, bmApply} = engine;
const cards = [...'23456789TJQKA'].flatMap(r => [...'shdc'].map(s => r + s));
const indices = n => Array.from({length:n}, (_,i) => i);
const plain = x => JSON.parse(JSON.stringify(x));
function fixture(n, draws = [], stacks) {
  assert.equal(new Set(draws).size, draws.length);
  return bmCreateHand({order:indices(n), deck:[...draws, ...cards.filter(c => !draws.includes(c))].reverse(), stacks}, 0);
}
const act = (h, action, amount) => bmApply(h, {action, amount});
const obs = h => plain(bmObservation(h));
const net = h => plain(h.result).map(s => s.net);
function rejectsUnchanged(h, decision) {
  const before = JSON.stringify(h);
  assert.throws(() => bmApply(h, decision), err => err.name === 'Error' && !!err.message);
  assert.equal(JSON.stringify(h), before);
}
function checkDown(h) {
  while (!h.result) {
    assert.ok(obs(h).legalActions.includes('check'));
    act(h, 'check');
  }
}

test('each deal has a shuffled complete deck and permutation; rotation covers every position once', () => {
  for (let n = 2; n <= 6; n++) {
    const deals = bmMakeSchedule(n, 10);
    assert.equal(deals.length, 10);
    assert.equal(new Set(deals.map(d => d.deck.join())).size, 10);
    assert.ok(new Set(deals.map(d => d.order.join())).size > 1);
    for (const d of deals) {
      assert.deepEqual([...d.deck].sort(), [...cards].sort());
      assert.deepEqual([...d.order].sort((a,b) => a-b), indices(n));
    }
    const deal = deals[0], before = JSON.stringify(deal);
    const hands = indices(n).map(k => bmCreateHand(deal, k));
    assert.equal(new Set(hands[0].seats.map(s => s.pos)).size, n);
    for (const i of indices(n)) {
      assert.deepEqual(hands.map(h => h.seats[i].participant).sort((a,b) => a-b), indices(n));
      assert.ok(hands.every(h => String(h.seats[i].holeCards) === String(hands[0].seats[i].holeCards)));
    }
    const other = JSON.stringify(hands[1]);
    act(hands[0], 'allin');
    while (!hands[0].result) act(hands[0], 'call');
    assert.equal(JSON.stringify(hands[1]), other);
    assert.equal(JSON.stringify(deal), before);
  }
  for (const args of [[1,2],[7,2],[2.5,1],[2,-1],[2,1.5]]) assert.throws(() => bmMakeSchedule(...args));
});

test('heads-up: SB/button opens, BB retains option, BB acts first every later street; burn and board order', () => {
  const draws = ['As','Kh','Ad','Kd', 'Qs','2d','4c','6s', 'Jh','8h', 'Tc','9d'];
  const h = fixture(2, draws);
  assert.equal(h.result, null);
  assert.deepEqual([obs(h).pos, obs(h).button, obs(h).pot, obs(h).callAmount, obs(h).holeCards], ['sb','sb',1.5,0.5,['Kh','Kd']]);
  act(h,'call',999);
  assert.deepEqual([obs(h).pos, obs(h).legalActions, obs(h).history[0].amount], ['bb',['check','raise','allin'],0.5]);
  act(h,'check');
  const board = ['2d','4c','6s','8h','9d'];
  for (const [street,len] of [['flop',3],['turn',4],['river',5]]) {
    assert.deepEqual([obs(h).street, obs(h).pos, obs(h).board, obs(h).minRaiseTo], [street,'bb',board.slice(0,len),1]);
    act(h,'check'); assert.equal(obs(h).pos,'sb'); act(h,'check');
  }
  assert.equal(h.actor,-1);
  assert.deepEqual(plain(h.result), [{pos:'sb',participant:0,net:-1},{pos:'bb',participant:1,net:1}]);
  rejectsUnchanged(h,{action:'fold'});
  assert.throws(() => bmObservation(h));
});

test('6-max pre/postflop order and isolated anonymous observations', () => {
  const [deal] = bmMakeSchedule(6,1), h = bmCreateHand(deal,0), rotated = bmCreateHand(deal,3);
  const order = [];
  while (h.street === 'preflop') {
    const o = obs(h);
    const encoded = JSON.stringify(o);
    const visible = new Set([...o.holeCards, ...o.board]);
    for (const card of cards.filter(c => !visible.has(c))) assert.ok(!encoded.includes(`"${card}"`), 'hidden card leak');
    assert.doesNotMatch(encoded, /participant|deck|model|endpoint|identity/i);
    assert.deepEqual(o,obs(rotated));
    const action = o.callAmount ? 'call' : 'check';
    order.push(o.pos); act(h,action); act(rotated,action);
  }
  assert.deepEqual(order,['utg','hj','co','btn','sb','bb']);
  const before = JSON.stringify(h), snapshot = bmObservation(h);
  snapshot.history[0].pos = ''; snapshot.board.pop(); snapshot.holeCards.pop(); snapshot.seats[0].stack = 0;
  assert.equal(JSON.stringify(h),before);
  const post = [];
  while (h.street === 'flop') { post.push(obs(h).pos); act(h,'check'); }
  assert.deepEqual(post,['sb','bb','utg','hj','co','btn']);
});

test('invalid decisions never mutate; decimal raise totals and incremental calls; full reraise reopens', () => {
  const h = fixture(2);
  for (const d of [null, 5, [], {}, 'fold', {action:'bogus'}, {action:'check'}, {action:'bet',amount:2},
    ...[undefined, null, '3', NaN, Infinity, -1, 0, 1.9, 2.01, 100.1].map(amount => ({action:'raise',amount}))]) rejectsUnchanged(h,d);
  act(h,'raise',3.3);
  assert.deepEqual([obs(h).pot, obs(h).callAmount, obs(h).minRaiseTo], [4.3,2.3,5.6]);
  rejectsUnchanged(h,{action:'raise',amount:5.5});
  act(h,'raise',5.6);
  assert.deepEqual([obs(h).callAmount,obs(h).minRaiseTo], [2.3,7.9]);
  act(h,'call','ignored');
  assert.deepEqual([obs(h).pot,obs(h).history.at(-1).amount,obs(h).maxRaiseTo], [11.2,2.3,94.4]);
  for (const action of ['raise','call']) rejectsUnchanged(h,{action,amount:10});
  rejectsUnchanged(h,{action:'bet',amount:0.9});
  act(h,'bet',3.1); act(h,'raise',6.2); act(h,'fold');
  assert.deepEqual(net(h),[8.7,-8.7]); // unmatched part refunded
  assert.equal(h.board.length,3); // no runout on a fold
});

test('replay frames preserve short blinds, actual payments and zero stacks before refunds/payout', () => {
  const h = fixture(2,[],[10,3.4]);
  act(h,'allin'); act(h,'call');
  assert.deepEqual(plain([h.initial,...h.history.map(({pot,stacks})=>({pot,stacks}))]),[
    {pot:1.5,stacks:{sb:9.5,bb:2.4}}, {pot:11,stacks:{sb:0,bb:2.4}}, {pot:13.4,stacks:{sb:0,bb:0}}]);
  assert.equal(h.seats.reduce((n,s)=>n+s.chips,0),134);
  const short = fixture(2,[],[0.3,0.4]);
  assert.deepEqual(plain(short.initial),{pot:0.7,stacks:{sb:0,bb:0}}); assert.ok(short.result);
});

test('multiple short all-ins reopen only for a player now facing a full raise, never reset raise size', () => {
  for (const sbStack of [6.9,7]) {
    const h = fixture(5,[],[sbStack,100,100,5,100]);
    act(h,'raise',4); // full increment 3
    assert.deepEqual([obs(h).minRaiseTo,obs(h).maxRaiseTo],[5,5]);
    act(h,'allin'); act(h,'call'); act(h,'allin'); act(h,'call');
    assert.equal(h.actor,2);
    assert.equal(obs(h).minRaiseTo, sbStack === 7 ? 10 : null);
    if (sbStack < 7) rejectsUnchanged(h,{action:'allin'});
    act(h,'call');
    assert.equal(h.actor,4); // called at 5, now faces <3 more
    assert.deepEqual(obs(h).legalActions,['fold','call']);
    rejectsUnchanged(h,{action:'raise',amount:10}); rejectsUnchanged(h,{action:'allin'});
    act(h,'call'); assert.equal(h.street,'flop');
  }
});

test('a short opening all-in can be raised by the unacted button but not by the player who checked', () => {
  const h = fixture(3,[],[100,1.4,100]);
  act(h,'call'); act(h,'call'); act(h,'check'); // flop SB BB BTN
  act(h,'check'); assert.equal(obs(h).minRaiseTo,0.4);
  act(h,'bet',0.4); assert.equal(obs(h).minRaiseTo,1.4);
  act(h,'call'); assert.deepEqual(obs(h).legalActions,['fold','call']);
  act(h,'call'); assert.equal(h.street,'turn');
});

test('unequal all-ins: clipped calls, dry side pots, automatic runout, main/side winners and refund', () => {
  const h = fixture(3,['As','Ks','Qs','Ad','Kd','Qd', '3h','2d','4c','6s', 'Jh','8h','Tc','9d'],[3,8,20]);
  act(h,'allin',0);
  assert.equal(obs(h).callAmount,2.5);
  act(h,'call',20);
  assert.deepEqual([obs(h).legalActions, obs(h).callAmount], [['fold','call','allin'],7]);
  act(h,'allin');
  assert.equal(h.board.length,5);
  assert.deepEqual(net(h),[6,2,-8]);
  const short = fixture(2,[],[100,0.7]);
  assert.deepEqual([obs(short).legalActions,obs(short).callAmount],[['fold','call'],0.2]);
  act(short,'call'); assert.ok(short.result);
  assert.ok(fixture(2,[],[100,0.2]).result); // no phantom call for the nominal BB
});

test('board tie splits dead money in integer chips; odd chip to first winner left of button', () => {
  const h = fixture(3,['2s','3s','4s','2d','3d','4d','5d','Th','Jh','Qh','6c','Kh','7c','Ah']);
  act(h,'call'); act(h,'fold'); act(h,'check'); checkDown(h);
  assert.deepEqual(net(h),[-0.5,0.3,0.2]);
});

test('seeded varying-stack games terminate, conserve chips and pay only in tenths', () => {
  const random = generator(1025);
  for (let trial = 0; trial < 160; trial++) {
    const n = 2 + trial % 5, [deal] = bmMakeSchedule(n,1);
    deal.stacks = indices(n).map(() => (1+Math.floor(random()*600))/10);
    const h = bmCreateHand(deal,trial % n);
    let actions = 0;
    while (!h.result) {
      assert.ok(++actions < 300);
      const o = obs(h), legal = o.legalActions;
      const action = legal[Math.floor(random()*legal.length)];
      const ticks = Math.round((o.maxRaiseTo-o.minRaiseTo)*10);
      const amount = (Math.round(o.minRaiseTo*10) + Math.floor(random()*(ticks+1)))/10;
      act(h,action,amount);
    }
    const deltas = net(h).map(x => x*10);
    assert.ok(deltas.every(Number.isInteger));
    assert.equal(deltas.reduce((a,b) => a+b),0);
    for (const i of indices(n)) assert.equal(h.seats[i].chips,deal.stacks[i]*10 + deltas[i]);
  }
});
