const { abHoleCardsToKey, abBestHandFrom7, abEval5 } = require('./cards');

// Partition of the web PREFLOP_HS table at the three actual decision thresholds.
const keys = str => new Set(str.split(' '));
const premium = keys('77 88 99 AA KK QQ JJ TT AKs AQs AKo'); // >= .65
const freeRaise = keys('44 55 66 AJs ATs A9s A8s A7s A6s A5s A4s A3s A2s KQs KJs KTs K9s K8s K7s K6s K5s QJs QTs Q9s Q8s JTs J9s T9s AQo AJo ATo A9o A8o A7o A6o A5o KQo KJo KTo QJo QTo'); // [.55,.65)
const weak = keys('42s 32s J2o T5o T4o T3o T2o 96o 95o 94o 93o 92o 86o 85o 84o 83o 82o 76o 75o 74o 73o 72o 65o 64o 63o 62o 54o 53o 52o 43o 42o 32o'); // < .45
const rank = c => '23456789TJQKA'.indexOf(c[0]);
const suits = ['s','h','d','c'];
const countSuit = (cards, suit) => cards.filter(c => c[1] === suit).length;
function isWet(board, ranks) {
  const n = Math.max(...suits.map(s => countSuit(board, s)));
  if (n >= 3) return true;
  if (board.length === 3 && ranks.length < 3) return false;
  let score = (ranks[0] - 8) * 0.2 + (board.length === 3 && n === 2 ? 3 : 0);
  ranks.slice(1).forEach((r, i) => { const gap = ranks[i] - r; score += gap === 1 ? 2 : gap === 2 ? 1 : gap <= 4 ? 0.3 : 0; });
  if (ranks.includes(12) && ranks.includes(0)) score++;
  const windows = Array.from({length:10}, (_, i) => [12-i,11-i,10-i,9-i]);
  windows.push([3,2,1,0], [12,3,2,1,0]);
  for (const w of windows) { const hits = w.filter(r => ranks.includes(r)).length; score += hits === 4 ? 2 : hits === 3 ? 1 : 0; }
  return score >= 7;
}
function postflop(ctx) {
  const { street, actor, seats, board, history, pot, highBet } = ctx;
  const hole = actor.holeCards, all = hole.concat(board), best = abBestHandFrom7(hole, board);
  const ranks = Array.from(new Set(board.map(rank))).sort((a,b) => b-a), high = ranks[0], hr = hole.map(rank);
  const playsBoard = board.length === 5 && abEval5(board).score === best.score;
  const locked = playsBoard && (best.cat === 9 || best.cat === 4 && ranks.includes(12) && ranks.includes(11) && suits.every(s => countSuit(board, s) < 3));
  let strength = [0.20,0.26,0.62,0.72,0.82,0.86,0.95,1,1,1][best.cat];
  if (best.cat === 0) strength += hr.filter(r => r > high).length * 0.09 + (high <= 5 ? 0.06 : 0);
  if (best.cat === 1) {
    if (hr[0] === hr[1]) strength = hr[0] > high ? 0.5 + hr[0]/60 : 0.34 + hr[0]/120;
    else if (hr.includes(high)) { const kicker = hr.find(r => r !== high); strength = 0.56 + (kicker > high ? 0.09 : kicker >= ranks[1] ? 0.04 : 0); }
    else if (hr.includes(ranks[1])) strength = 0.44;
    else if (hr.some(r => ranks.includes(r))) strength = 0.34;
  }
  if (playsBoard || best.cat <= 3 && hr[0] !== hr[1] && !hr.some(r => ranks.includes(r))) strength = 0.20;
  const flushDraw = board.length < 5 && best.cat < 5 && suits.some(s => countSuit(all,s) === 4 && countSuit(hole,s));
  const missing = new Set(), allRanks = all.map(rank);
  if (board.length < 5 && best.cat < 4) for (let top = 3; top <= 12; top++) {
    const w = Array.from({length:5}, (_, i) => (top - i + 13) % 13), absent = w.filter(r => !allRanks.includes(r));
    if (absent.length === 1 && w.filter(r => !ranks.includes(r)).length > 1) missing.add(absent[0]);
  }
  const outs = (flushDraw ? 9 : 0) + missing.size * (flushDraw ? 3 : 4);
  const live = seats.filter(s => !s.folded), multiway = live.length > 2, me = live.find(s => s.pos === actor.pos);
  const effective = Math.min(actor.stack, Math.max(0, ...live.filter(s => s !== me).map(s => s.stack + s.contributed - me.contributed)));
  const post = ['sb','bb','utg','hj','co','btn'];
  const ip = live.every(s => s.allIn || post.indexOf(s.pos) <= post.indexOf(me.pos));
  const price = ctx.limits.call, cap = me.totalContrib + price;
  const odds = price / (price + seats.reduce((sum,s) => sum + Math.min(s.totalContrib, cap), 0) || 1);
  const wet = isWet(board, ranks), last = board[board.length-1], earlier = board.slice(0,-1);
  const flushChange = board.length > 3 && countSuit(earlier,last[1]) === 2;
  const overcard = board.length > 3 && earlier.every(c => rank(c) < rank(last));
  const aggressor = history.filter(a => a.street === 'preflop' && ['raise','allin','bet'].includes(a.action)).pop();
  const cbet = street === 'flop' && aggressor && aggressor.pos === me.pos && !history.some(a => a.street === street && a.pos === me.pos);
  const passive = { action: price ? 'call' : 'check', rationale: `${best.desc}，按当前价格继续，不主动扩大底池。` };
  const size = (fraction, rationale) => ({action: highBet ? 'raise' : 'bet', amount: Math.min(me.contributed + effective, Math.max(ctx.limits.min, highBet + pot * fraction)), rationale});
  if (locked) return { action: passive.action, rationale: '公共牌锁定平局。' };
  if (!price) {
    if (strength >= 0.62) return size(wet ? 0.7 : 0.5, '成牌价值下注，湿润牌面扩大尺度。');
    if (strength >= 0.55 && !multiway && !flushChange && (!wet || ip)) return size(0.33, '单挑小注收取价值。');
    if (cbet && ip && !wet && !multiway && strength >= 0.28 && effective > pot) return size(0.33, '利用位置和翻前主动权持续下注。');
    if (outs >= 8 && ip && !multiway && effective >= pot) return size(0.5, '有位置的强听牌半诈唬。');
    return passive;
  }
  if (strength >= (wet || multiway ? 0.82 : 0.72) && effective > price) return size(0.65, '强成牌价值加注。');
  const threshold = (odds >= 0.30 ? 0.55 : odds >= 0.19 ? 0.43 : 0.34) + (multiway ? 0.08 : 0) + (wet && odds >= 0.30 ? 0.05 : 0) + (overcard && strength < 0.55 ? 0.03 : 0);
  if (strength >= 0.72 || strength >= threshold || outs / (50-board.length) * (multiway ? 0.75 : 0.90) >= odds) return passive;
  return {action:'fold', rationale:'当前成牌与听牌不足以支付跟注价格。'};
}
function localDecision(ctx) {
  if (ctx.board.length) return postflop(ctx);
  const key = abHoleCardsToKey(ctx.actor.holeCards);
  if (ctx.limits.canRaise && (premium.has(key) || !ctx.limits.call && freeRaise.has(key))) return {action:'raise', amount:ctx.limits.min, rationale:`${key} 达到主动加注门槛。`};
  if (!ctx.limits.call) return {action:'check', rationale:'无需追加筹码，可以免费看牌。'};
  return weak.has(key) ? {action:'fold', rationale:`${key} 未达到翻前跟注门槛。`} : {action:'call', rationale:`${key} 达到翻前继续投入门槛。`};
}
module.exports = { localDecision };
