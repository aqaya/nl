import test from 'node:test';
import assert from 'node:assert/strict';
import scene from './wechat/cloudfunctions/poker/lib/range-builder-scene.js';

const {positions, scenarios, makeScene} = scene;
const streets = ['preflop', 'flop', 'turn', 'river'];
const depths = [100, 150, 200, 300];
const postKinds = ['limp', 'srp', '3bet', '4bet'];
const orders = {6: ['utg', 'hj', 'co', 'btn', 'sb', 'bb'],
  9: ['utg', 'utg1', 'mp', 'lj', 'hj', 'co', 'btn', 'sb', 'bb']};
const ticks = bb => { assert.ok(Number.isSafeInteger(bb * 10)); return bb * 10; };
const keys = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), names.split(' ').sort());
const base = {seats: 6, depth: 100, hero: 'btn', street: 'river', kind: '4bet'};

// Independent auditor: no route templates or generator helpers. Walk clockwise
// from the last actor; a seat is owed a turn if unacted or behind on this street.
function audit(hand) {
  keys(hand, 'config seed board pot toCall players line actions responseBet');
  const {seats, depth, hero, street, kind} = hand.config, order = orders[seats];
  const row = Object.fromEntries(order.map(pos => [pos, {paid: 0, total: 0, folded: false, acted: false}]));
  const stack = p => depth * 10 - p.total;
  const live = () => order.filter(pos => !row[pos].folded);
  const high = () => Math.max(...live().map(pos => row[pos].paid));
  const pot = () => Object.values(row).reduce((sum, p) => sum + p.total, 0);
  let st = 0, cursor = 0, lastRaise = 10, preRaises = 0;
  const dealt = [0, 3, 4, 5][streets.indexOf(street)];
  assert.equal(hand.board.length, dealt);
  assert.equal(new Set(hand.board).size, dealt);
  hand.board.forEach(c => assert.match(c, /^[2-9TJQKA][cdhs]$/));
  function next() {
    for (let i = 0; i < seats; i++) {
      const pos = order[(i + cursor) % seats], p = row[pos];
      if (!p.folded && stack(p) && (!p.acted || p.paid !== high())) return pos;
    }
    return null;
  }
  function advance() {
    assert.equal(next(), null, 'street closed before all responses');
    assert.equal(live().length, 2);
    assert.ok(live().every(pos => stack(row[pos]) > 0 && row[pos].paid === high()));
    Object.values(row).forEach(p => { p.paid = 0; p.acted = false; });
    st++; cursor = seats - 2; lastRaise = 10;
  }
  assert.ok(hand.line.length >= 2);
  for (const [i, event] of hand.line.entries()) {
    keys(event, 'pos street action to pot');
    const {pos, action} = event, p = row[pos], to = ticks(event.to);
    if (streets[st] !== event.street) advance();
    assert.equal(streets[st], event.street);
    if (i < 2) {
      const blind = ['sb', 'bb'][i];
      assert.deepEqual([event.street, pos, action, to], ['preflop', blind, blind, [5, 10][i]]);
    } else {
      assert.equal(pos, next(), `wrong actor on ${event.street}`);
      const outstanding = high();
      if (action === 'fold' || action === 'check') {
        assert.equal(to, p.paid); assert.equal(action === 'check', p.paid === outstanding);
        p.folded = action === 'fold';
      } else if (action === 'call') {
        assert.ok(to > p.paid); assert.equal(to, Math.min(outstanding, p.paid + stack(p)));
      } else {
        assert.ok(['bet', 'raise', 'allin'].includes(action));
        const cap = Math.min(p.paid + stack(p), Math.max(...live().filter(x => x !== pos).map(x => row[x].paid + stack(row[x]))));
        assert.equal(action, to === cap ? 'allin' : outstanding ? 'raise' : 'bet');
        assert.ok(to > outstanding && to <= cap && (to === cap || to - outstanding >= lastRaise));
        lastRaise = Math.max(lastRaise, to - outstanding);
        if (!st && ++preRaises === 1) assert.equal(event.to,2.5,'首开固定 2.5 BB');
      }
      p.acted = true; cursor = (order.indexOf(pos) + 1) % seats;
    }
    assert.ok(to >= p.paid && to - p.paid <= stack(p));
    p.total += to - p.paid; p.paid = to;
    assert.equal(ticks(event.pot), pot());
  }
  if (streets[st] !== street) advance(); // current street may have zero actions
  assert.equal(streets[st], street); assert.equal(next(), hero);
  assert.equal(preRaises, (st ? postKinds : ['rfi', '3bet', '4bet', '5bet']).indexOf(kind));
  if (!st && kind === 'rfi') assert.ok(hand.line.slice(2).every(e => e.action === 'fold'));
  if (!st && ['4bet', '5bet'].includes(kind)) assert.ok(hand.line.some(e => e.action === 'raise' && e.pos === hero));
  if (st && kind === 'limp') assert.ok(hand.line.some(e => e.street === 'preflop' && e.pos === 'bb' && e.action === 'check'));
  assert.deepEqual(hand.players, order.map(pos => ({pos, stack: stack(row[pos]) / 10, paid: row[pos].paid / 10, folded: row[pos].folded})));
  assert.equal(ticks(hand.pot), pot());
  assert.equal(pot() + hand.players.reduce((sum, p) => sum + ticks(p.stack), 0), seats * depth * 10);
  const call = high() - row[hero].paid;
  assert.equal(ticks(hand.toCall), call);
  const cap = Math.min(row[hero].paid + stack(row[hero]), Math.max(...live().filter(x => x !== hero).map(x => row[x].paid + stack(row[x]))));
  const expected = new Set(), mins = {};
  function attack(id, min, jamId) {
    expected.add(jamId);
    if (min < cap) { expected.add(id); mins[id] = min; }
  }
  const response = ticks(hand.responseBet);
  if (call) {
    assert.equal(response, 0); expected.add('fold'); expected.add('call');
    if (high() < cap) attack('raise', high() + lastRaise, 'allin');
  } else {
    attack('bet', 10, 'allin');
    if (!hand.line.some(e => e.street === street)) {
      assert.ok(response >= 10 && response <= cap);
      expected.add('check-fold'); expected.add('check-call');
      if (response < cap) attack('check-raise', 2 * response, 'check-allin');
    } else { assert.equal(response, 0); expected.add('check'); }
  }
  assert.deepEqual(hand.actions.map(a => a.id).sort(), [...expected].sort());
  for (const a of hand.actions) {
    const sized = a.id in mins;
    keys(a, sized ? 'id label min max' : 'id label'); assert.ok(typeof a.label === 'string' && a.label.length);
    if (a.id === 'raise' && !st && !preRaises) assert.deepEqual([a.min,a.max],[2.5,2.5]);
    else if (sized) { assert.equal(ticks(a.min), mins[a.id]); assert.equal(ticks(a.max), cap - 1); assert.ok(a.min <= a.max); }
  }
}

test('replay every table, stack depth, street, hero and supported route', () => {
  for (const seats of [6, 9]) {
    const order = orders[seats]; assert.deepEqual(positions(seats), order);
    for (const depth of depths) for (const hero of order) for (const street of streets) {
      const c = {seats, depth, street, hero};
      const allowed = scenarios(c);
      assert.deepEqual(allowed, street !== 'preflop' ? postKinds :
        ['rfi', '3bet', '4bet', '5bet'].filter(k => ['rfi', '4bet'].includes(k) ? hero !== 'bb' : hero !== 'utg'));
      for (const kind of allowed) for (const seed of [0, 1, 7, 2147483647]) {
        const hand = makeScene({...c, kind}, seed);
        assert.deepEqual(hand.config, {...c, kind}); assert.equal(hand.seed, seed); audit(hand);
      }
    }
  }
});

test('seed corpus covers street textures, decision types and a donk into the previous aggressor', () => {
  const seen = new Set();
  for (let seed = 0; seed < 200; seed++) {
    const hand = makeScene({...base, depth: 300, hero: 'co'}, seed); audit(hand);
    for (const street of ['flop', 'turn']) seen.add(hand.line.filter(e => e.street === street).map(e => e.action).join('/'));
    const river = hand.line.filter(e => e.street === 'river');
    seen.add(river.map(e => e.action).join('/'));
    const turnBet = hand.line.find(e => e.street === 'turn' && e.action === 'bet');
    if (turnBet && turnBet.pos === hand.config.hero && river[0]?.action === 'bet') seen.add('donk');
    if (river.some(e => e.action === 'allin')) assert.deepEqual(hand.actions.map(a => a.id).sort(), ['call', 'fold']);
  }
  for (const branch of ['check/check', 'bet/call', 'check/bet/call', '', 'check', 'bet', 'allin', 'check/bet', 'check/allin', 'donk']) assert.ok(seen.has(branch), branch);
});

test('JSON replay and board replacement leave betting history and menu unchanged', () => {
  const c = Object.freeze({...base, seats: 9, hero: 'utg1'}), seed = 2147483647;
  const h = makeScene(c, seed), cards = Object.freeze(['Ac', 'Ad', 'As', 'Ah', 'Th']);
  assert.deepEqual(h, JSON.parse(JSON.stringify(h)));
  assert.deepEqual(h, makeScene(c, seed));
  const changed = makeScene(c, seed, cards); assert.deepEqual(changed, {...h, board: cards});
  assert.notEqual(changed.board, cards);
  assert.deepEqual(makeScene({...base, street: 'flop'}, seed).board, h.board.slice(0, 3));
  assert.notDeepEqual(h.board, makeScene(c, 0).board);
});

test('reject invalid inputs, noncanonical cards and unavailable routes without substitution', () => {
  assert.throws(() => positions('6'));
  for (const seed of [-1, 2147483648, NaN, 0.1, '0', undefined]) assert.throws(() => makeScene(base, seed));
  for (const delta of [{hero: 'utg1'}, {depth: 125}, {seats: 7}, {street: 'showdown'}, {kind: 'squeeze'},
    {street: 'preflop', hero: 'bb', kind: 'rfi'}, {street: 'preflop', hero: 'utg', kind: '3bet'}]) {
    assert.throws(() => makeScene({...base, ...delta}, 0));
  }
  for (const board of [null, 'As', [], Array(5), ['As','As','Th','2c','4d'], ...['as','AS','10h','1d','Ad\n',null].map(c => ['Ah','Kh','Th','3d',c])]) {
    assert.throws(() => makeScene(base, 0, board));
  }
  assert.throws(() => makeScene({...base, street: 'preflop', kind: 'rfi'}, 0, ['As']));
  assert.throws(() => makeScene({...base, street: 'flop'}, 0, ['Ac','2d','Jd','9c']));
});
