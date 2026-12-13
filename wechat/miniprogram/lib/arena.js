const { abBuildDeck, abShuffle, abBestHandFrom7, _calcBattleSidePots } = require('./cards');

const POS = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const POST = ['sb', 'bb', 'utg', 'hj', 'co', 'btn'];
const STACKS = [200, 100, 50, 25];
const RESIGN = '提前弃牌，按当前牌力结算';
const bb = n => Math.round(n * 10) / 10;
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const n = Math.floor(Math.random() * 16);
  return (c === 'x' ? n : (n & 3) | 8).toString(16);
});

function chooseSeat(mode, next, random = Math.random) {
  const pos = POS.includes(mode) ? mode : mode === 'sequential' && next ? next : POS[Math.floor(random() * 6)];
  return { pos, next: mode === 'sequential' ? POS[(POS.indexOf(pos) + 5) % 6] : next };
}
function snapshot(h) {
  const stacks = {};
  h.seats.forEach(s => { stacks[s.pos] = s.stack; });
  return { pot: h.pot, board: h.board.slice(), stacks };
}
function createHand({ heroPos, stack = 100, deck = abShuffle(abBuildDeck()), stacks, handId = uuid() }) {
  const h = { heroPos, handId, startedAt: new Date().toISOString(), deck: deck.slice(),
    board: [], pot: 1.5, street: 'preflop', actor: 'utg', highBet: 1, minRaise: 1, actions: [], result: null, timeCardUsed: false };
  h.seats = POS.map(pos => {
    const startStack = stacks ? stacks[pos] : stack;
    const blind = pos === 'sb' ? 0.5 : pos === 'bb' ? 1 : 0;
    return { pos, startStack, stack: bb(startStack - blind), contributed: blind, totalContrib: blind,
      folded: false, allIn: startStack === blind, hasActed: false, holeCards: [] };
  });
  for (let round = 0; round < 2; round++) for (const pos of POST) seat(h, pos).holeCards.push(h.deck.pop());
  h.initial = snapshot(h);
  return h;
}
const seat = (h, pos = h.actor) => h.seats.find(s => s.pos === pos);

// Same reopening rule as abBetLimits: multiple short raises may cumulatively reopen action.
function limits(h, s = seat(h)) {
  const owed = Math.max(0, bb(h.highBet - s.contributed));
  const opponent = h.seats.some(o => o !== s && !o.folded && !o.allIn && o.stack > 0);
  return { call: Math.min(owed, s.stack), max: bb(s.stack + s.contributed), min: bb(h.highBet + h.minRaise),
    canRaise: !s.folded && !s.allIn && opponent && s.stack > owed && (!s.hasActed || owed >= h.minRaise),
    needsAction: !s.folded && !s.allIn && s.stack > 0 && (owed > 0 || (!s.hasActed && opponent)) };
}
function legalAction(request, { call, min, max, canRaise }, highBet) {
  const action = request.action;
  if (canRaise && ['raise', 'bet', 'allin'].includes(action)) {
    const n = Number(request.amount);
    const amount = action === 'allin' ? max : Math.min(max, Math.max(min, Number.isFinite(n) ? bb(n) : min));
    return { action: amount === max ? 'allin' : highBet ? 'raise' : 'bet', amount };
  }
  if (!call) return { action: 'check', amount: 0 };
  return action === 'fold' ? { action, amount: 0 } : { action: 'call', amount: call };
}
function sizes(h) {
  const { canRaise, min, max } = limits(h);
  if (!canRaise) return [];
  const choices = new Map();
  const add = (amount, label) => {
    if (amount >= min && amount < max && !choices.has(amount)) choices.set(amount, label);
  };
  add(min, '最小');
  if (h.street === 'preflop') {
    for (const m of [2, 2.5, 3, 3.5, 4, 5, 6]) add(Math.ceil(h.highBet * m * 10 - 1e-9) / 10, `${m} 倍`);
  } else {
    for (const [n, label] of [[1/3,'1/3'],[1/2,'1/2'],[2/3,'2/3'],[3/4,'3/4'],[1,'1'],[1.25,'1.25'],[1.5,'1.5']]) add(bb(h.highBet + h.pot * n), `${label} 池`);
  }
  choices.set(max, '全下');
  return Array.from(choices, ([amount, label]) => ({ amount, label: `${label} · ${amount} BB` }));
}

// Settle each layer independently; odd tenths go clockwise starting left of BTN.
function settle(h, reason, pots = _calcBattleSidePots(h.seats)) {
  const scores = {};
  h.seats.filter(s => !s.folded).forEach(s => { scores[s.pos] = abBestHandFrom7(s.holeCards, h.board).score; });
  const payouts = {}, winners = new Set();
  const credit = (pos, n) => { payouts[pos] = bb((payouts[pos] || 0) + n); };
  for (const p of pots) {
    if (p.refund) {
      credit(p.refund, p.amount);
      h.pot = bb(h.pot - p.amount);
    } else {
      const best = Math.max(...p.eligible.map(pos => scores[pos]));
      const tied = POST.filter(pos => p.eligible.includes(pos) && scores[pos] === best);
      const chips = Math.round(p.amount * 10);
      tied.forEach((pos, i) => {
        winners.add(pos);
        credit(pos, (Math.floor(chips / tied.length) + Number(i < chips % tied.length)) / 10);
      });
    }
  }
  h.seats.forEach(s => { s.stack = bb(s.stack + (payouts[s.pos] || 0)); });
  h.actor = null;
  h.result = { handId: h.handId, startedAt: h.startedAt, endedAt: new Date().toISOString(), heroPos: h.heroPos,
    net: bb((payouts[h.heroPos] || 0) - seat(h, h.heroPos).totalContrib), pot: h.pot, board: h.board.slice(),
    initial: h.initial, blinds: { sb: 0.5, bb: 1 }, seats: h.seats.map(({ pos, startStack, holeCards }) => ({pos, startStack, holeCards: holeCards.slice()})),
    actions: h.actions.slice(), winners: Array.from(winners), payouts, pots, reason };
}
function advance(h) {
  if (h.seats.filter(s => !s.folded).length === 1) return settle(h, '其他人都弃牌');
  let order = h.street === 'preflop' ? POS : POST;
  let start = (order.indexOf(h.actor) + 1) % 6;
  while (true) {
    for (let i = 0; i < 6; i++) {
      const pos = order[(start + i) % 6];
      if (limits(h, seat(h, pos)).needsAction) { h.actor = pos; return; }
    }
    if (h.street === 'river') return settle(h, 'showdown');
    const count = h.street === 'preflop' ? 3 : 1;
    h.deck.pop(); // burn one before every street, including all-in runout
    for (let i = 0; i < count; i++) h.board.push(h.deck.pop());
    h.street = {preflop:'flop', flop:'turn', turn:'river'}[h.street];
    h.highBet = 0;
    h.minRaise = 1;
    h.seats.forEach(s => { s.contributed = 0; s.hasActed = false; });
    order = POST;
    start = 0;
  }
}
function act(h, pos, request, source, requestId) {
  if (h.result || h.actor !== pos || !limits(h).needsAction) return null;
  const s = seat(h), move = legalAction(request, limits(h,s), h.highBet);
  if (move.action === 'fold') s.folded = true;
  else if (move.action !== 'check') {
    const pay = move.action === 'call' ? move.amount : bb(move.amount - s.contributed);
    s.stack = bb(s.stack - pay);
    s.contributed = bb(s.contributed + pay);
    s.totalContrib = bb(s.totalContrib + pay);
    h.pot = bb(h.pot + pay);
    s.allIn = s.stack === 0;
    if (s.contributed > h.highBet) {
      h.minRaise = Math.max(h.minRaise, bb(s.contributed - h.highBet));
      h.highBet = s.contributed;
    }
  }
  s.hasActed = true;
  const step = { seq: h.actions.length + 1, street: h.street, pos, ...move, source, ...snapshot(h) };
  if (requestId) step.requestId = requestId;
  h.actions.push(step);
  advance(h);
  return step;
}
function resign(h) {
  if (h.result) return;
  seat(h, h.heroPos).folded = true;
  // Web's early-exit contract is deliberately NOT a normal side-pot showdown:
  // all live opponents contest the entire current pot; no refund or future cards.
  settle(h, RESIGN, [{ amount: h.pot, eligible: h.seats.filter(s => !s.folded).map(s => s.pos) }]);
}
function perspective(h) {
  const s = seat(h);
  return { street: h.street, board: h.board.slice(), pot: h.pot, highBet: h.highBet,
    actor: { pos: s.pos, stack: s.stack, holeCards: s.holeCards.slice() }, limits: limits(h),
    seats: h.seats.map(({pos, stack, contributed, totalContrib, folded, allIn}) => ({pos, stack, contributed, totalContrib, folded, allIn})),
    history: h.actions.map(({pos, street, action, amount}) => ({pos, street, action, amount})) };
}
module.exports = { POS, STACKS, RESIGN, bb, uuid, chooseSeat, createHand, limits, legalAction, sizes, act, resign, perspective };
