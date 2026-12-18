'use strict';

// 教学到达频率，不是求解器策略或胜率。每个具体底牌组合从 1 开始，只乘英雄
// 已经做过的动作的估计频率；对手行动提供位置、加注层数和价格，不反推暗牌。
// 盲注不是自愿选择，RFI 尚未行动便不筛牌。深度是连续的启发式修正，不套用 100BB 表。
const RANKS = 'AKQJT98765432';
const STREETS = ['preflop', 'flop', 'turn', 'river'];
const BOARD_LEN = [0, 3, 4, 5];
const DECK = Array.from(RANKS, (r, i) => Array.from('shdc', (s, suit) => ({
  name: r + s, rank: 14 - i, suit
}))).flat();
const SEATS6 = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const SEATS9 = ['utg', 'utg+1', 'mp', 'lj', 'hj', 'co', 'btn', 'sb', 'bb'];
const clip = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const ramp = (x, threshold, width) => clip((x - threshold) / width + 0.5);
const matrixKey = (i, j) => i === j ? RANKS[i] + RANKS[i]
  : i < j ? RANKS[i] + RANKS[j] + 's' : RANKS[j] + RANKS[i] + 'o';

// Position looseness relative to the button. Blinds are separate roles, not simply
// the two loosest late positions. LJ is also the common alias of six-handed UTG.
function position(pos, seats) {
  if (pos === 'sb') return 0.90;
  if (pos === 'bb') return 0.82;
  const order = seats === 9 ? SEATS9 : SEATS6;
  const alias = seats === 6 && pos === 'lj' ? 'utg' : pos === 'utg1' ? 'utg+1' : pos;
  const distanceToButton = (order.length - 3) - order.indexOf(alias);
  return [1, 0.65, 0.45, 0.28, 0.18, 0.10, 0][distanceToButton] || 0;
}

// Snapshot each observed hero decision BEFORE updating the pot/wager. Rebuild
// prices from street totals (no antes); never read terminal pot, stack or kind as
// historical evidence. A short all-in call does not start a new raise level.
function decisions(scene, current) {
  const events = [];
  const hero = scene.config.hero.toLowerCase();
  let street = -1, paid, highest, raises, aggressor, pot = 0;
  for (const e of scene.line) {
    const s = STREETS.indexOf(e.street);
    if (s < 0 || s < street) throw new Error('行动街次无效');
    if (s > current) break;
    if (s !== street) {
      street = s; paid = new Map(); highest = 0; raises = 0; aggressor = null;
    }
    const pos = e.pos.toLowerCase(), previous = paid.get(pos) || 0;
    const money = ['sb', 'bb', 'call', 'bet', 'raise', 'allin'].includes(e.action);
    const to = money ? e.to : previous;
    if (!Number.isFinite(to) || to < previous) throw new Error('行动投入无效');
    const aggressive = ['bet', 'raise', 'allin'].includes(e.action) && to > highest;
    if (pos === hero && e.action !== 'sb' && e.action !== 'bb') {
      events.push({ street, action: e.action === 'allin' ? (aggressive ? 'raise' : 'call') : e.action,
        raises, aggressor, pot, highest, to, cost: Math.max(0, highest - previous), put: to - previous });
    }
    if (aggressive) { raises++; aggressor = pos; }
    highest = Math.max(highest, to); pot += to - previous; paid.set(pos, to);
  }
  return events;
}

function preflop(a, b, e, config) {
  const pair = a.rank === b.rank, suited = a.suit === b.suit, gap = a.rank - b.rank;
  const hi = (a.rank - 2) / 12, lo = (b.rank - 2) / 12;
  const connected = clip(1 - (gap - 1) / 4);
  const wheel = suited && a.rank === 14 && b.rank <= 5;
  const deep = clip(Math.log2(config.depth / 100), -1, 2);
  // Extra implied odds for small pairs and suited connected hands; reverse
  // implied odds for offsuit broadways as stacks deepen.
  const quality = pair ? 0.55 + 0.51 * hi + deep * 0.043 * (1 - hi)
    : 0.46 * hi + 0.31 * lo + 0.075 * connected + (suited ? 0.115 : 0) + (wheel ? 0.075 : 0)
      + deep * (suited ? 0.014 + 0.03 * connected : -0.022 * hi);
  const pos = position(config.hero.toLowerCase(), config.seats);
  const opener = e.aggressor ? position(e.aggressor, config.seats) : 0;
  // Facing an earlier opener, more raises, or a higher price shifts continuation
  // toward stronger hands. A blind discount can widen a call, not an open raise.
  const level = Math.min(3, e.raises);
  const pressure = level ? 0.085 * level + 0.055 * (1 - opener) : 0;
  const size = e.action === 'raise' || e.action === 'bet' ? e.to / Math.max(1, e.highest)
    : e.cost / Math.max(1, e.pot);
  if (e.action === 'check') return 1 - 0.77 * ramp(quality, 0.76, 0.31);
  if (e.action === 'fold') return 0;
  if (e.action === 'call') {
    const threshold = 0.44 - 0.14 * pos + pressure + 0.08 * Math.max(0, level - 1) + 0.23 * Math.log2(1 + size);
    const trap = 1 - (level >= 3 ? 0.15 : 0.68) * ramp(quality, 0.9, 0.2);
    return ramp(quality, threshold, 0.28) * trap;
  }
  if (e.action !== 'raise' && e.action !== 'bet') throw new Error('未知翻前动作');
  const threshold = (level ? 0.69 - 0.05 * pos + pressure : 0.68 - 0.21 * pos)
    + 0.070 * Math.log2(Math.max(1, size / 2));
  const bluff = wheel && level ? 0.14 / level : 0;
  return Math.max(bluff, ramp(quality, threshold, level ? 0.25 : 0.32));
}

// Best five-card category, including wheel and straight flush. Comparing with
// the exposed board avoids treating everybody as holding trips on a trips flop.
function straightOutlook(mask) {
  let best = 0;
  if (mask & (1 << 14)) mask |= 1 << 1;
  for (let top = 5; top <= 14; top++) {
    let bits = (mask >> (top - 4)) & 31, count = 0;
    while (bits) { count++; bits &= bits - 1; }
    best = Math.max(best, count);
  }
  return best;
}
function features(cards) {
  const count = Array(15).fill(0), suits = [0, 0, 0, 0], masks = [0, 0, 0, 0];
  let mask = 0;
  for (const {rank, suit} of cards) {
    count[rank]++; suits[suit]++; masks[suit] |= 1 << rank; mask |= 1 << rank;
  }
  const pairs = count.filter(n => n >= 2).length, trip = count.includes(3);
  const straight = straightOutlook(mask), flush = Math.max(...suits);
  const category = flush >= 5 && straightOutlook(masks[suits.indexOf(flush)]) === 5 ? 8
    : count.includes(4) ? 7 : trip && pairs >= 2 ? 6 : flush >= 5 ? 5 : straight === 5 ? 4
      : trip ? 3 : pairs >= 2 ? 2 : pairs ? 1 : 0;
  return { count, suits, straight, flush, category, top: Math.max(...cards.map(c => c.rank)) };
}
function postflop(a, b, board, texture, e) {
  if (e.action === 'fold') return 0;
  const hand = features([...board, a, b]);
  const improvement = hand.category > texture.category;
  const pairRank = a.rank === b.rank || texture.count[a.rank] ? a.rank : texture.count[b.rank] ? b.rank : 0;
  const pairQuality = pairRank ? clip(0.78 + (pairRank - texture.top) * 0.072, 0.13, 1) : 0;
  const high = (a.rank - 2) / 12, kicker = (b.rank - 2) / 12;
  let value = 0.12 + high * 0.17 + kicker * 0.055;
  if (improvement) {
    value = hand.category === 1 ? 0.37 + 0.38 * pairQuality + 0.05 * (a.rank === pairRank ? kicker : high)
      : [0, 0, 0.78, 0.84, 0.90, 0.92, 0.96, 0.985, 1][hand.category] + 0.024 * pairQuality;
  } else if (hand.category >= 4) {
    // Shared board straight/flush/full house: do not assume a private monster.
    value = 0.49 + 0.08 * high;
  }
  const flushDraw = hand.flush === 4 && hand.suits.some((n, i) => n === 4 && texture.suits[i] < 4);
  const straightDraw = hand.straight === 4 && texture.straight < 4;
  const draw = e.street === 3 ? 0 : (flushDraw ? 0.23 : 0) + (straightDraw ? 0.13 : 0);
  const wet = clip((texture.flush - 1) * 0.23 + (texture.straight - 2) * 0.19);
  const ratio = (e.action === 'call' ? e.cost : e.put) / Math.max(1, e.pot);
  const price = clip(Math.log2(1 + ratio), 0, 3);
  if (e.action === 'check') return clip(0.90 - 0.43 * value - 0.18 * draw + 0.08 * wet);
  if (e.action === 'call') return ramp(value + draw, 0.31 + 0.17 * price + 0.06 * e.raises, 0.42)
    * (1 - 0.47 * ramp(value, 0.84, 0.19));
  if (e.action !== 'bet' && e.action !== 'raise') throw new Error('未知翻后动作');
  const blocker = [a, b].some(c => c.rank === 14 && texture.suits[c.suit] >= 2);
  const bluff = (0.065 + (blocker ? 0.09 : 0) + 0.53 * draw) / (1 + price + wet + e.raises);
  return clip(bluff + 0.94 * ramp(value + draw * 0.47, 0.52 + 0.105 * price + 0.08 * e.raises, 0.40));
}

function buildRange(scene) {
  const { config } = scene, current = STREETS.indexOf(config.street);
  if (current < 0) throw new Error('未知街次');
  const visible = scene.board.slice(0, BOARD_LEN[current]);
  const blocked = new Set(visible);
  const board = visible.map(name => DECK.find(c => c.name === name));
  if (board.length !== BOARD_LEN[current] || blocked.size !== board.length || board.some(c => !c)) throw new Error('公共牌无效');
  const events = decisions(scene, current);
  const streets = BOARD_LEN.map(n => board.slice(0, n));
  const textures = streets.map(cards => cards.length ? features(cards) : null);
  const rows = Array.from({length: 169}, (_, k) => ({key: matrixKey(Math.floor(k / 13), k % 13), weight: 0, entry: 0, legal: 0}));
  for (let i = 0; i < 51; i++) for (let j = i + 1; j < 52; j++) {
    const a = DECK[i], b = DECK[j];
    if (blocked.has(a.name) || blocked.has(b.name)) continue;
    const x = 14 - a.rank, y = 14 - b.rank;
    const row = rows[a.suit === b.suit ? x * 13 + y : y * 13 + x];
    row.legal++;
    let reach = 1, entry = 1;
    for (const e of events) {
      if (!reach) break;
      reach *= e.street === 0 ? preflop(a, b, e, config) : postflop(a, b, streets[e.street], textures[e.street], e);
      if (e.street < current) entry = reach;
    }
    row.entry += entry; row.weight += reach;
  }
  return rows;
}

const almost = (a, b) => Math.abs(a - b) <= 8 * Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
const ACTIONS = new Set(['fold', 'call', 'check', 'allin', 'raise', 'bet', 'check-fold', 'check-call', 'check-raise', 'check-allin']);
const SIZED = new Set(['bet', 'raise', 'check-raise']);
function addWeight(map, action, to, weight) {
  if (weight === 0) return;
  const id = to === undefined ? action : action + ':' + to.toPrecision(15);
  if (!map.has(id)) map.set(id, to === undefined ? {action, weight: 0} : {action, to, weight: 0});
  map.get(id).weight += weight;
}
function distribution(map, denominator) {
  return Array.from(map.values(), item => ({...item, pct: (item.weight / denominator) * 100}));
}
function summarize(scene, rows, allocation) {
  if (!allocation || Object.prototype.toString.call(allocation) !== '[object Object]') throw new Error('分配格式无效');
  const allowed = new Map(scene.actions.map(a => [a.id, a]));
  const available = new Map(rows.map(r => [r.key, r.weight]));
  for (const key of Object.keys(allocation)) {
    if (!(available.get(key) > 0)) throw new Error('不可分配无权重手牌: ' + key);
  }
  const main = new Map(), afterCheck = new Map();
  let total = 0, assigned = 0, remaining = 0, complete = true;
  for (const {key, weight} of rows) {
    total += weight;
    if (!weight) continue;
    const parts = Object.prototype.hasOwnProperty.call(allocation, key) ? allocation[key] : [];
    if (!Array.isArray(parts)) throw new Error('动作分配须为数组: ' + key);
    // Compensated sum for decimal frequencies; do not treat a tiny unassigned
    // hand as complete just because its contribution rounds out of the total.
    let sum = 0, compensation = 0;
    for (const p of parts) {
      if (!p || !ACTIONS.has(p.action) || !allowed.has(p.action)) throw new Error('非法动作: ' + key);
      const spec = allowed.get(p.action);
      if (SIZED.has(p.action)) {
        if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max) || spec.min <= 0 || spec.max < spec.min || !Number.isFinite(p.to) || p.to <= 0 ||
            !almost(p.to * 10, Math.round(p.to * 10)) ||
            (p.to < spec.min && !almost(p.to, spec.min)) || (p.to > spec.max && !almost(p.to, spec.max))) throw new Error('非法尺度: ' + key);
      } else if ('to' in p) throw new Error('该动作不接受尺度: ' + key);
      if (!Number.isFinite(p.pct) || p.pct < 0 || p.pct > 100 && !almost(p.pct, 100)) throw new Error('非法百分比: ' + key);
      const add = p.pct - compensation, next = sum + add;
      compensation = (next - sum) - add; sum = next;
      if (sum > 100 && !almost(sum, 100)) throw new Error('手牌分配超过 100%: ' + key);
    }
    const full = almost(sum, 100), fraction = full ? 1 : sum / 100;
    if (!full) complete = false;
    assigned += weight * fraction; remaining += weight * (1 - fraction);
    for (const p of parts) {
      const w = weight * (p.pct / (full ? sum : 100));
      const to = SIZED.has(p.action) ? Math.round(p.to * 10) / 10 : undefined;
      if (p.action.startsWith('check-')) {
        addWeight(main, 'check', undefined, w); addWeight(afterCheck, p.action, to, w);
      } else addWeight(main, p.action, to, w);
    }
  }
  const checkWeight = main.has('check') ? main.get('check').weight : 0;
  return {total, assigned, remaining, complete: total > 0 && complete, byAction: distribution(main, total),
    checkWeight, conditional: distribution(afterCheck, checkWeight)};
}

// Match only; unlike an equity parser this never supplies a default range or
// silently assigns a percentage. Invalid tokens fail closed for batch editing.
function matchRange(expr, rows) {
  if (typeof expr !== 'string' || !expr.trim()) return [];
  const keys = rows.filter(r => r.weight > 0).map(r => r.key);
  if (expr.trim() === '*') return keys;
  const selected = new Set();
  const parse = s => {
    const m = /^([AKQJT2-9])([AKQJT2-9])([SO]?)$/.exec(s);
    if (!m) return null;
    const i = RANKS.indexOf(m[1]), j = RANKS.indexOf(m[2]);
    if (i === j && m[3]) return null;
    return {hi: Math.min(i, j), lo: Math.max(i, j), suit: m[3].toLowerCase()};
  };
  function add(hi, lo, suit) {
    if (hi === lo) selected.add(matrixKey(hi, hi));
    else for (const s of suit || 'so') selected.add(RANKS[hi] + RANKS[lo] + s);
  }
  const normalized = expr.trim().toUpperCase().replace(/10/g, 'T').replace(/\s*-\s*/g, '-');
  for (const token of normalized.split(/[,，\s]+/).filter(Boolean)) {
    const plus = token.endsWith('+');
    const endpoints = (plus ? token.slice(0, -1) : token).split('-');
    const a = parse(endpoints[0]), b = endpoints.length === 2 ? parse(endpoints[1]) : a;
    if (!a || !b || endpoints.length > 2 || (plus && endpoints.length > 1) || a.suit !== b.suit) return [];
    if (a.hi === a.lo && b.hi === b.lo) {
      for (let i = plus ? 0 : Math.min(a.hi, b.hi); i <= Math.max(a.hi, b.hi); i++) add(i, i, '');
    } else if (a.hi === b.hi && a.lo !== a.hi && b.lo !== b.hi) {
      for (let j = plus ? a.hi + 1 : Math.min(a.lo, b.lo); j <= Math.max(a.lo, b.lo); j++) add(a.hi, j, a.suit);
    } else if (a.lo - a.hi === b.lo - b.hi) {
      for (let i = Math.min(a.hi, b.hi); i <= Math.max(a.hi, b.hi); i++) add(i, i + a.lo - a.hi, a.suit);
    } else return [];
  }
  return keys.filter(k => selected.has(k));
}

module.exports = { buildRange, summarize, matchRange };
