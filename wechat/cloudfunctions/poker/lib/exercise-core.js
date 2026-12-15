'use strict';

// Server only. Plans and states are JSON session data; only view() is for the client.
const { abBuildDeck, abShuffle, abBestHandFrom7, _calcBattleSidePots } = require('./cards');
const { bb, limits, POS } = require('./arena');
const positions = { 6: POS, 9: ['utg', 'utg1', 'mp', 'lj', 'hj', 'co', 'btn', 'sb', 'bb'] };
const streets = ['preflop', 'flop', 'turn', 'river'];
const boardSize = { preflop: 0, flop: 3, turn: 4, river: 5 };
const pots = ['srp', '3bet', '4bet', 'squeeze'];
const profiles = {
  compact:  { open: 2, three: 6, squeeze: 8, four: 14, fraction: 1 / 3 },
  standard: { open: 2.5, three: 8, squeeze: 10, four: 18, fraction: 0.5 },
  large:    { open: 3, three: 10, squeeze: 12, four: 22, fraction: 0.75 },
};
const pick = xs => xs[Math.floor(Math.random() * xs.length)];
const fail = message => { throw new Error(message); };
const keysAre = (x, keys) => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
function reply(text, keys) {
  if (typeof text !== 'string' || text.length > 8192) fail('模型须返回一个 JSON 对象。');
  const trimmed = text.trim(), fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  let value;
  try { value = JSON.parse(fenced ? fenced[1] : trimmed); } catch { fail('模型返回的 JSON 无效。'); }
  if (!keysAre(value, keys)) fail(`模型 JSON 字段应恰为 ${keys.join(', ')}。`);
  return value;
}
const seat = (s, pos = s.actor) => s.seats.find(p => p.pos === pos);
const postOrder = order => [...order.slice(-2), ...order.slice(0, -2)];

// A complete preflop orbit followed by any necessary responses to raises.
// Never remove the cold caller from a squeeze, even if they eventually fold.
function preflop(order, pot, r) {
  const steps = order.map(pos => [pos, pos === r.open ? 'open' : pos === r.flat ? 'call' :
    pos === r.reraise ? (pot === 'squeeze' ? 'squeeze' : 'three') : 'fold']);
  if (pot === '3bet') steps.push([r.open, 'call']);
  if (pot === '4bet') steps.push([r.open, 'four'], [r.reraise, 'call']);
  if (pot === 'squeeze') steps.push([r.open, r.continue === r.open ? 'call' : 'fold'],
    [r.flat, r.continue === r.flat ? 'call' : 'fold']);
  return steps;
}
function responseAt(steps, hero) {
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i][0] === hero && steps[i][1] === 'call') return i;
  return -1;
}
function routesFor(c, order) {
  const choices = [];
  function offer(pot, roles, a, b) {
    if (c.pot !== 'random' && c.pot !== pot) return;
    for (const [hero, villain] of [[a,b], [b,a]]) {
      if ((c.hero !== 'random' && c.hero !== hero) || (c.villain !== 'random' && c.villain !== villain)) continue;
      if (c.street === 'preflop') {
        // Stop BEFORE hero's response. Seats yet to act cannot be folded out of turn.
        const steps = preflop(order, pot, roles);
        const at = responseAt(steps, hero);
        if (at < 0 || steps.slice(0, at).filter(([, move]) => move === 'fold').length !== order.length - 2) continue;
      }
      const priors = ['turn','river'].includes(c.street) ? ['checks','bet-call'] : ['none'];
      const targets = c.street === 'preflop' ? ['response'] : ['no-bet','facing-bet'];
      for (const prior of priors) for (const target of targets) {
        choices.push({ pot, hero, villain, route: { ...roles, prior, target } });
      }
    }
  }
  for (let i = 0; i < order.length; i++) for (let j = i + 1; j < order.length; j++) {
    const open = order[i], later = order[j];
    offer('srp', { open, flat: later }, open, later);
    for (const pot of ['3bet','4bet']) offer(pot, { open, reraise: later }, open, later);
    for (let k = j + 1; k < order.length; k++) for (const stay of [open, later]) {
      const reraise = order[k];
      offer('squeeze', { open, flat: later, reraise, continue: stay }, stay, reraise);
    }
  }
  return choices;
}
function prepare(config) {
  const c = config;
  if (!keysAre(c, ['seats','pot','hero','villain','street','stack','mode']) || ![6,9].includes(c.seats) ||
      !['random',...pots].includes(c.pot) || !streets.includes(c.street) || ![50,100,200].includes(c.stack) ||
      !['single','play'].includes(c.mode)) fail('请检查桌型、底池、起始街、筹码和练习模式。');
  const order = positions[c.seats];
  if (![c.hero,c.villain].every(p => p === 'random' || order.includes(p))) fail('所选位置不在当前桌型，请更换位置。');
  if (c.hero !== 'random' && c.hero === c.villain) fail('玩家和对手不能在同一位置。');
  let choices = routesFor(c, order);
  if (!choices.length) {
    const reason = c.street !== 'preflop' ? '挤压路线需要开池、冷跟、再加注三个依次行动的位置。' : ({
      srp: '单加注路线中，只有大盲面对开池时，其余座位才都已行动。',
      '3bet': '玩家须先开池，然后面对后位对手的 3-bet。',
      '4bet': '对手须先开池，玩家从后位 3-bet 后面对其 4-bet。',
      squeeze: '须有第三人先开池，玩家冷跟、后位对手挤压，开池者弃牌后才轮到玩家。',
      random: '没有轮到玩家且只剩双方在局的标准翻前路线。',
    })[c.pot];
    fail(`${reason}请将双方位置设为随机，或更换底池。`);
  }
  const resolved = { ...c };
  for (const field of ['pot','hero','villain']) {
    resolved[field] = pick([...new Set(choices.map(row => row[field]))]);
    choices = choices.filter(row => row[field] === resolved[field]);
  }
  return { config: resolved, routes: choices.map(({route}, i) => ({id: `r${i + 1}`, ...route})) };
}
function questionPrompt(plan) {
  const count = boardSize[plan.config.street];
  return `设计一道无限注德州扑克决策题。配置 ${JSON.stringify(plan.config)}。从下列合法路线选一个 id，不得改座位。` +
    `open 开池，flat 跟注，reraise 再加注（4bet 由开池者再加注），continue 为挤压后留下的跟注者。prior 为之前翻后街的行动，target 为题目面对的下注。\n${JSON.stringify(plan.routes)}\n` +
    `尺度依次为（开池/3bet/挤压/4bet 本街总额 BB；翻后底池比例，最多有效后手的一半）：compact 2/6/8/14、1/3；standard 2.5/8/10/18、1/2；large 3/10/12/22、3/4。` +
    `选择 sizing 及适合路线的牌。只输出 JSON，字段为 route（id 字符串）、sizing、heroCards、villainCards、board。` +
    `双方各两张，board 恰好 ${count} 张，只给当前已发公共牌；牌为 As、Th 这样的两字符字符串，不可重复。不要给答案、未来牌、行动列表或底池总额。`;
}

// The existing arena's limits() is seat-count independent; unlike legalAction(),
// we must reject malformed inference instead of rounding/clamping it into a move.
function legal(s) {
  if (!s.actor) return { actions: [], min: 0, max: 0, call: 0 };
  const { call, min, max, canRaise } = limits(s, seat(s));
  const actions = call ? ['fold','call'] : ['check'];
  if (canRaise && max >= min) actions.push(s.highBet ? 'raise' : 'bet');
  if (canRaise || (call && call === seat(s).stack)) actions.push('allin');
  return { actions, min: Math.min(min, max), max, call };
}
function validated(s, move) {
  if (!keysAre(move, ['action','amount'])) fail('行动须包括 action 和 amount。');
  const {action, amount} = move, l = legal(s);
  if (!l.actions.includes(action) || typeof amount !== 'number' || !Number.isSafeInteger(amount * 10) || amount < 0) fail('非法行动或金额（单位为 0.1 BB）。');
  if (action === 'bet' || action === 'raise') {
    if (amount < l.min || amount > l.max) fail(`本街下注总额须在 ${l.min} 至 ${l.max} BB 之间。`);
    return { action, amount };
  }
  const fixed = action === 'allin' ? l.max : action === 'call' ? l.call : 0;
  if (amount !== 0 && amount !== fixed) fail('金额与该行动不符。');
  return { action, amount: fixed };
}
function settle(s, live) {
  const scores = new Map(live.map(p => [p.pos, live.length === 1 ? 0 : abBestHandFrom7(p.holeCards, s.board).score]));
  const clockwise = postOrder(s.seats.map(p => p.pos)), winners = new Set();
  let awarded = 0;
  for (const pot of _calcBattleSidePots(s.seats)) {
    let recipients;
    if (pot.refund) recipients = [pot.refund];
    else {
      const best = Math.max(...pot.eligible.map(p => scores.get(p)));
      recipients = clockwise.filter(p => pot.eligible.includes(p) && scores.get(p) === best);
      for (const p of recipients) winners.add(p);
      awarded = bb(awarded + pot.amount);
    }
    const units = Math.round(pot.amount * 10), n = recipients.length;
    recipients.forEach((pos,i) => {
      const p = seat(s,pos);
      p.stack = bb(p.stack + (Math.floor(units / n) + Number(i < units % n)) / 10);
    });
  }
  s.result = `${live.length === 1 ? '弃牌结束' : '摊牌'}：${[...winners].join('、')} ${winners.size > 1 ? '平分' : '赢得'} ${awarded} BB。`;
  s.seats.forEach(p => { p.contributed = 0; });
  s.actor = null; s.phase = 'review'; s.pot = 0;
}
function advance(s) {
  const live = s.seats.filter(p => !p.folded);
  if (live.length === 1) return settle(s, live);
  const pre = s.seats.map(p => p.pos), post = postOrder(pre);
  let order = s.street === 'preflop' ? pre : post, start = order.indexOf(s.actor) + 1;
  while (true) {
    for (let i = 0; i < order.length; i++) {
      const pos = order[(start + i) % order.length];
      if (limits(s, seat(s,pos)).needsAction) {
        s.actor = pos; s.phase = pos === s.hero ? 'hero' : 'opponent'; return;
      }
    }
    if (s.street === 'river') return settle(s, live);
    s.street = streets[streets.indexOf(s.street) + 1];
    s.deck.pop(); // burn; supplied visible board cards were reserved outside the deck
    while (s.board.length < boardSize[s.street]) s.board.push(s.reserved.length ? s.reserved.shift() : s.deck.pop());
    s.highBet = 0; s.minRaise = 1;
    for (const p of s.seats) { p.contributed = 0; p.hasActed = false; }
    order = post; start = 0;
  }
}
function apply(s, move, stopAfter = false) {
  const p = seat(s), {action, amount} = move;
  if (action === 'fold') p.folded = true;
  else if (action !== 'check') {
    const pay = action === 'call' ? amount : bb(amount - p.contributed);
    p.stack = bb(p.stack - pay); p.contributed = bb(p.contributed + pay);
    p.totalContrib = bb(p.totalContrib + pay); s.pot = bb(s.pot + pay); p.allIn = !p.stack;
    if (p.contributed > s.highBet) {
      s.minRaise = Math.max(s.minRaise, bb(p.contributed - s.highBet)); s.highBet = p.contributed;
    }
  }
  p.hasActed = true;
  s.actions.push({pos:p.pos, street:s.street, action, amount});
  if (stopAfter && action !== 'fold') {
    s.phase = 'review'; s.actor = null; s.result = '单题决策已记录，不再继续发牌。';
  } else advance(s);
}
function deal(plan, modelText) {
  const q = reply(modelText, ['route','sizing','heroCards','villainCards','board']);
  const r = plan.routes.find(x => x.id === q.route), c = plan.config;
  if (!r || typeof q.sizing !== 'string' || !Object.hasOwn(profiles, q.sizing)) fail('未选择已列出的路线或尺度。');
  if (![q.heroCards,q.villainCards,q.board].every(Array.isArray) || q.heroCards.length !== 2 ||
      q.villainCards.length !== 2 || q.board.length !== boardSize[c.street]) fail('底牌或公共牌数量与题目不符。');
  const all = [...q.heroCards,...q.villainCards,...q.board], cards = abBuildDeck();
  if (new Set(all).size !== all.length || !all.every(card => cards.includes(card))) fail('牌例包含重复或无效的牌。');
  const order = positions[c.seats], profile = profiles[q.sizing];
  const s = {hero:c.hero, villain:c.villain, mode:c.mode, street:'preflop', actor:order[0], phase:'hero',
    board:[], reserved:q.board.slice(), deck:abShuffle(cards.filter(card => !all.includes(card))), seats:[],
    pot:1.5, highBet:1, minRaise:1, actions:[], result:'', feedback:'', focus:null};
  for (const pos of order) {
    const blind = pos === 'sb' ? 0.5 : pos === 'bb' ? 1 : 0;
    const holeCards = pos === c.hero ? q.heroCards : pos === c.villain ? q.villainCards : [s.deck.pop(), s.deck.pop()];
    s.seats.push({pos, holeCards, stack:bb(c.stack - blind), contributed:blind, totalContrib:blind, folded:false, allIn:false, hasActed:false});
  }
  function replay(street, pos, action, amount = 0) {
    if (s.street !== street || s.actor !== pos) fail('路线与实际行动顺序不符。');
    apply(s, validated(s, {action, amount}));
  }
  const steps = preflop(order, c.pot, r);
  const stop = c.street === 'preflop' ? responseAt(steps, c.hero) : steps.length;
  for (const [pos, tag] of steps.slice(0, stop)) {
    if (tag === 'fold' || tag === 'call') replay('preflop', pos, tag);
    else replay('preflop', pos, 'raise', profile[tag]);
  }
  function villainBet(street) {
    if (s.actor === c.hero) replay(street, c.hero, 'check');
    const effective = Math.min(seat(s,c.hero).stack, seat(s,c.villain).stack);
    const amount = Math.max(1, bb(Math.min(effective / 2, s.pot * profile.fraction)));
    replay(street, c.villain, 'bet', amount);
  }
  for (const street of streets.slice(1, streets.indexOf(c.street))) {
    if (r.prior === 'checks') { replay(street, s.actor, 'check'); replay(street, s.actor, 'check'); }
    else { villainBet(street); replay(street, c.hero, 'call'); }
  }
  if (r.target === 'facing-bet') villainBet(c.street);
  if (r.target === 'no-bet' && s.actor === c.villain) replay(c.street, c.villain, 'check');
  if (s.actor !== c.hero || s.street !== c.street || s.seats.filter(p => !p.folded).length !== 2 || s.reserved.length ||
      [c.hero,c.villain].some(pos => seat(s,pos).folded || !seat(s,pos).stack)) fail('重放未得到指定的双人决策点。');
  return s;
}
function publicTable(s) {
  return {seats:s.seats.map(({pos,stack,contributed,folded}) => ({pos,stack,paid:contributed,folded})),
    street:s.street, pot:s.pot, board:s.board.slice(), actions:s.actions.map(a => ({...a})), legal:legal(s)};
}
function view(s) {
  return {...publicTable(s), phase:s.phase, hero:s.hero, villain:s.villain, heroCards:seat(s,s.hero).holeCards.slice(),
    result:s.result, feedback:s.feedback};
}
function requireTurn(s, phase) {
  if (s.phase !== phase) fail('当前练习阶段不能执行此操作。');
}
function act(s, request) {
  requireTurn(s, 'hero');
  const move = validated(s, request);
  // Review one key decision in isolation. No later action, board, payout or other
  // player's private cards can enter the review context, even after a showdown.
  const atStake = Math.max(legal(s).call, move.action === 'call' ? move.amount : bb(move.amount - seat(s).contributed));
  if (!s.focus || atStake > s.focus.atStake) s.focus = {atStake, decision:{...publicTable(s),
    hero:s.hero, villain:s.villain, heroCards:seat(s).holeCards.slice(), choice:move}};
  apply(s, move, s.mode === 'single');
  return s;
}
function opponentPrompt(s) {
  requireTurn(s, 'opponent');
  return '代表行动者进行无限注德州扑克决策。只能选 legal.actions 中的一项。bet/raise 的 amount 是本街总额，须在 min/max 内，精确到 0.1 BB；其他行动填 0。只输出 {"action":"...","amount":0}。\n' +
    JSON.stringify({...publicTable(s), actor:s.villain, holeCards:seat(s,s.villain).holeCards});
}
function opponent(s, modelText) {
  requireTurn(s, 'opponent');
  apply(s, validated(s, reply(modelText, ['action','amount'])));
  return s;
}
function reviewPrompt(s) {
  requireTurn(s, 'review');
  return '你是德州扑克教练。仅根据以下玩家作决定时可见的局面及玩家选择，用中文简要点评这一关键决定，比较合法替代行动、尺度和理由。不猜暗牌、后续发牌或结果，不宣称 GTO 正解。只输出 {"feedback":"点评"}。\n' + JSON.stringify(s.focus.decision);
}
function review(s, modelText) {
  requireTurn(s, 'review');
  const {feedback} = reply(modelText, ['feedback']);
  if (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 3000) fail('模型点评应为 1 至 3000 字的文本。');
  s.feedback = feedback.trim(); s.phase = 'done'; return s;
}
module.exports = { prepare, questionPrompt, deal, view, act, opponentPrompt, opponent, reviewPrompt, review };
