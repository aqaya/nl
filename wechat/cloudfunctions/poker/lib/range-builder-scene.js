'use strict';

const SIX = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const NINE = ['utg', 'utg1', 'mp', 'lj', 'hj', 'co', 'btn', 'sb', 'bb'];
const STREETS = ['preflop', 'flop', 'turn', 'river'];
const DEPTHS = [100, 150, 200, 300];
const PRE = ['rfi', '3bet', '4bet', '5bet'];
const OPEN_TICKS = 25; // 2.5 BB
const POST = ['limp', 'srp', '3bet', '4bet'];
const DECK = [];
for (const rank of '23456789TJQKA') for (const suit of 'cdhs') DECK.push(rank + suit);

function requireRule(ok, message) {
  if (!ok) throw new Error(message);
}
function positions(seats) {
  requireRule(seats === 6 || seats === 9, '桌型须为 6 或 9 人。');
  return (seats === 6 ? SIX : NINE).slice();
}

// A standard heads-up raising war: the earlier seat opens and can 4-bet;
// the later seat can 3-bet and 5-bet. Do not silently swap roles/positions.
function pairs(order, hero, street, kind) {
  const result = [];
  for (let i = 0; i < order.length; i++) for (let j = i + 1; j < order.length; j++) {
    const a = order[i], b = order[j];
    if (street === 'preflop') {
      if (hero !== (kind === 'rfi' || kind === '4bet' ? a : b)) continue;
    } else if ((hero !== a && hero !== b) || (kind === 'limp' && b !== 'bb')) continue;
    result.push([a, b]);
  }
  return result;
}
function scenarios({seats, depth, street, hero}) {
  const order = positions(seats);
  requireRule(order.includes(hero) && STREETS.includes(street), '位置或街次无效。');
  requireRule(depth === undefined || DEPTHS.includes(depth), '有效后手无效。');
  return (street === 'preflop' ? PRE : POST).filter(k => pairs(order, hero, street, k).length);
}

function randomIndex(seed) {
  let state = seed;
  return n => {
    state = (state + 0x6D2B79F5) | 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return Math.floor(((x ^ (x >>> 14)) >>> 0) / 4294967296 * n);
  };
}
function boardFor(street, override, seed) {
  const n = [0, 3, 4, 5][STREETS.indexOf(street)];
  if (override !== undefined) {
    requireRule(Array.isArray(override) && override.length === n, '公共牌张数与街次不符。');
    const cards = Array.from(override);
    requireRule(cards.every(c => DECK.includes(c)) && new Set(cards).size === n, '公共牌重复或不规范。');
    return cards;
  }
  const deck = DECK.slice(), rand = randomIndex(seed ^ 0x31415926);
  for (let i = 0; i < n; i++) {
    const j = i + rand(deck.length - i);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck.slice(0, n);
}

// Integer ticks (0.1 BB) throughout the betting engine. queue contains exactly
// the seats still owed an action, starting with the next actor, including BB's option.
function table(order, depth) {
  const players = order.map(pos => ({pos, stack: depth * 10, paid: 0, folded: false}));
  const post = [...players.slice(-2), ...players.slice(0, -2)];
  const s = {players, line: [], pot: 0, high: 10, increment: 10, street: 'preflop', queue: players.slice()};
  function record(p, action, to) {
    const delta = to - p.paid;
    requireRule(Number.isInteger(to) && delta >= 0 && delta <= p.stack, '行动投入超出后手。');
    p.stack -= delta;
    p.paid = to;
    s.pot += delta;
    s.line.push({street: s.street, pos: p.pos, action, to: to / 10, pot: s.pot / 10});
  }
  record(post[0], 'sb', 5);
  record(post[1], 'bb', 10);
  function ceiling(p) {
    const others = players.filter(q => q !== p && !q.folded);
    return Math.min(p.stack + p.paid, Math.max(...others.map(q => q.stack + q.paid)));
  }
  function act(pos, action, to) {
    const p = s.queue.shift();
    requireRule(p && p.pos === pos && !p.folded && p.stack > 0, '行动顺序错误。');
    if (action === 'fold' || action === 'check') {
      requireRule(action === 'fold' ? p.paid < s.high : p.paid === s.high, '弃牌或过牌节点错误。');
      p.folded = action === 'fold';
      to = p.paid;
    } else if (action === 'call') {
      requireRule(p.paid < s.high, '无待跟注额。');
      to = Math.min(s.high, p.paid + p.stack);
    } else {
      const cap = ceiling(p);
      requireRule(action === (to === cap ? 'allin' : s.high ? 'raise' : 'bet') &&
        to > s.high && to <= cap && (to === cap || to >= s.high + s.increment), '下注或加注尺度无效。');
      s.increment = Math.max(s.increment, to - s.high);
      s.high = to;
      // Both pre- and postflop orders follow the same circle.
      const i = players.indexOf(p);
      s.queue = [...players.slice(i + 1), ...players.slice(0, i)].filter(q => !q.folded && q.stack > 0);
    }
    record(p, action, to);
  }
  function advance(street) {
    requireRule(!s.queue.length && STREETS[STREETS.indexOf(s.street) + 1] === street, '上一街尚未结束。');
    s.queue = post.filter(p => !p.folded);
    requireRule(s.queue.length === 2 && s.queue.every(p => p.stack > 0 && p.paid === s.high), '翻后需要两个非全下玩家。');
    for (const p of players) p.paid = 0;
    s.street = street;
    s.high = 0;
    s.increment = 10;
  }
  return Object.assign(s, {act, advance, ceiling});
}

// A size field never aliases the separate effective shove; its upper bound
// is the last non-all-in total on our 0.1 BB grid. A short shove is still legal.
function options(s, responseBet) {
  const p = s.queue[0], cap = s.ceiling(p), actions = [];
  function fixed(id, label) { actions.push({id, label}); }
  function aggression(id, label, min, jamId, jamLabel) {
    if (min < cap) actions.push({id, label, min: min / 10, max: (cap - 1) / 10});
    fixed(jamId, jamLabel);
  }
  if (p.paid < s.high) {
    fixed('fold', '弃牌'); fixed('call', '跟注');
    if (s.street === 'preflop' && s.high === 10) {
      actions.push({id:'raise',label:'加注至',min:OPEN_TICKS/10,max:OPEN_TICKS/10});
      fixed('allin','全下');
    } else if (cap > s.high) aggression('raise', '加注至', s.high + s.increment, 'allin', '全下');
  } else {
    if (!responseBet) fixed('check', '过牌到底');
    aggression('bet', '下注至', 10, 'allin', '全下');
    if (responseBet) {
      fixed('check-fold', '过牌后弃牌'); fixed('check-call', '过牌后跟注');
      if (responseBet < cap) aggression('check-raise', '过牌后加注至', 2 * responseBet, 'check-allin', '过牌后全下');
    }
  }
  return actions;
}

function makeScene(config, seed, boardOverride) {
  const {seats, depth, street, hero, kind} = config;
  requireRule(Number.isInteger(seed) && seed >= 0 && seed <= 2147483647, '种子须为 0 到 2147483647 的整数。');
  requireRule(DEPTHS.includes(depth) && scenarios(config).includes(kind), '所选位置、深度和题型没有合法路线。');
  const order = positions(seats), rand = randomIndex(seed), pick = xs => xs[rand(xs.length)];
  const board = boardFor(street, boardOverride, seed);
  const [early, late] = pick(pairs(order, hero, street, kind));
  const s = table(order, depth);
  // Keep the opening draw in the seeded sequence so later decisions still replay identically.
  const sizes = [pick([OPEN_TICKS]), pick([70, 80, 100]), pick([180, 210, 230])];
  const targetPre = street === 'preflop';
  const raises = targetPre ? PRE.indexOf(kind) : POST.indexOf(kind);
  let done = 0;
  while (s.queue.length) {
    const p = s.queue[0];
    if (targetPre && p.pos === hero && done === raises) break;
    if (p.pos !== early && p.pos !== late) s.act(p.pos, 'fold');
    else if (done < raises) s.act(p.pos, 'raise', sizes[done++]);
    else s.act(p.pos, p.paid === s.high ? 'check' : 'call');
  }
  let response = 0;
  for (let i = 1; i <= STREETS.indexOf(street); i++) {
    s.advance(STREETS[i]);
    const [oop, ip] = s.queue;
    const cap = s.ceiling(oop);
    // Reserve chips on every completed street; only the target may face a shove.
    const size = Math.max(10, Math.min(Math.floor(cap / 3), Math.round(s.pot * pick([0.33, 0.5, 0.75]))));
    if (s.street !== street) {
      const branch = rand(3);
      if (branch !== 1) s.act(oop.pos, 'check');
      if (!branch) s.act(ip.pos, 'check');
      else {
        const [bettor, caller] = branch === 1 ? [oop, ip] : [ip, oop];
        s.act(bettor.pos, 'bet', size); s.act(caller.pos, 'call');
      }
    } else if (oop.pos === hero && !rand(2)) response = size;
    else if (ip.pos === hero && !rand(2)) s.act(oop.pos, 'check');
    else {
      if (oop.pos === hero) s.act(oop.pos, 'check');
      const jam = !rand(6);
      s.act(s.queue[0].pos, jam ? 'allin' : 'bet', jam ? cap : size);
    }
  }
  const p = s.queue[0];
  requireRule(p && p.pos === hero, '未抵达英雄行动节点。');
  return {config: {seats, depth, street, hero, kind}, seed, board, pot: s.pot / 10,
    toCall: Math.min(s.high - p.paid, p.stack) / 10,
    players: s.players.map(q => ({pos: q.pos, stack: q.stack / 10, paid: q.paid / 10, folded: q.folded})),
    line: s.line, actions: options(s, response), responseBet: response / 10};
}

module.exports = {positions, scenarios, makeScene};
