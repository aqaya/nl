const { parseRangeString } = require('../lib/range');
const { abBuildDeck, abShuffle, abBestHandFrom7 } = require('../lib/cards');
const ref = require('./reference');

function rangeMap(text) {
  const result = new Map();
  for (const token of String(text || '').trim().split(/[\s,]+/).filter(Boolean)) {
    const match = /^([a-z\d]+(?:\+|-[a-z\d]+)?)(?::(\d+(?:\.\d+)?|\.\d+))?$/i.exec(token);
    if (!match || Number(match[2]) > 100) throw Error('范围格式错误：' + token);
    const keys = parseRangeString(match[1]);
    if (!keys.size) throw Error('未知手牌型：' + token);
    for (const key of keys.keys()) result.set(key, match[2] === undefined ? 100 : Number(match[2]));
  }
  if (!result.size) throw Error('请输入范围，例如 22+, AKs:50');
  return result;
}
function boardCards(text, min = 0) {
  const tokens = String(text || '').trim().replace(/10/g,'T').split(/[\s,]+/).filter(Boolean);
  if (tokens.some(t => !/^(?:[2-9TJQKA][cdhs])+$/i.test(t))) throw Error('公共牌格式错误，例如 Ah Kd 7s');
  const cards = tokens.reduce((a,t) => a.concat(t.match(/../g).map(ref._normalizeCard)), []);
  if (cards.length < min || cards.length > 5) throw Error(`公共牌须为 ${min}–5 张`);
  if (new Set(cards).size !== cards.length) throw Error('公共牌重复');
  return cards;
}
function combos(text, board) {
  const cards = ref._calcExplicitHand(text || '');
  if (cards) {
    if (cards[0] === cards[1]) throw Error('底牌重复');
    if (cards.some(c => board.includes(c))) throw Error('底牌与公共牌冲突');
    return [{cards, weight:1, key:cards.join('')}];
  }
  const rows = [];
  for (const [key, pct] of rangeMap(text)) {
    if (pct > 0) for (const c of ref._handToCombos(key)) {
      if (!c.some(x => board.includes(x))) rows.push({cards:c, weight:pct/100, key});
    }
  }
  return rows;
}
const legal = (h,v) => !h.cards.includes(v.cards[0]) && !h.cards.includes(v.cards[1]);
const scenarios = {equity:['eqHero','eqVillain','eqBoard'],eqdist:['edHero','edVillain','edBoard'],replayer:['rpHand','rpVillRange','rpBoard']};
function randomValue(tool, values, key, kind, count) {
  const group = scenarios[tool] || [], isBoard = kind === 'board';
  let used = [];
  if (group.length && !isBoard) {
    try { used = boardCards(values[group[2]]); } catch (_) { /* let users replace malformed inputs independently */ }
  }
  // Reserve a joint legal deal for the other inputs before drawing the requested cards.
  const other = group.slice(0,2).filter(k => k !== key && values[k]).map(k => {
    try { return combos(values[k],used); } catch (_) { return null; }
  }).filter(Boolean);
  if (other.length === 2) {
    let pair;
    abShuffle(other[1]);
    for (const h of abShuffle(other[0])) {
      const v = other[1].find(v => legal(h,v));
      if (v) { pair = h.cards.concat(v.cards); break; }
    }
    if (!pair) throw Error('双方无合法对局组合，请先更改范围');
    used = used.concat(pair);
  } else if (other.length) {
    if (!other[0].length) throw Error('其他范围被公共牌完全阻挡');
    used = used.concat(other[0][Math.floor(Math.random()*other[0].length)].cards);
  }
  if (kind === 'range') {
    const picked = ref._randomHandTypes(1 + Number(Math.random() < 0.5)).filter(h => ref._handToCombos(h).some(cs => !cs.some(c => used.includes(c))));
    if (picked.length) return picked.join(', ');
    const rank = ref.RANKS.find(r => used.filter(c => c[0] === r).length < 3);
    return rank + rank;
  }
  return abShuffle(abBuildDeck().filter(c => !used.includes(c))).slice(0, isBoard ? count : 2).join(' ');
}
function weighted(rows) {
  let total = 0;
  const ends = rows.map(r => (total += r.weight));
  return () => {
    let lo = 0, hi = rows.length-1, target = Math.random()*total;
    while (lo < hi) { const mid = (lo+hi)>>1; if (ends[mid] > target) hi=mid; else lo=mid+1; }
    return rows[lo];
  };
}
// Yield during both the O(hero × villain) compatibility pass and every showdown.
// A legal pair must have probability proportional to w(hero) × w(villain).
function* simulate({hero, villain, board, samples, byType = false}) {
  const hc = combos(hero,board), vc = combos(villain,board), groups = new Map();
  if (!Number.isSafeInteger(samples) || samples < 1) throw Error('采样数须为正整数');
  const pickVillain = weighted(vc), deck = abBuildDeck().filter(c => !board.includes(c));
  for (const h of hc) {
    const key = byType ? h.key : 'all';
    let mass = 0;
    for (const v of vc) if (legal(h,v)) mass += v.weight;
    if (mass > 0) {
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push({cards:h.cards, weight:h.weight*mass});
    }
    yield 0;
  }
  if (!groups.size) throw Error('双方无合法对局组合');
  const rows = [], total = samples * groups.size;
  let completed = 0;
  for (const [key, group] of groups) {
    const pickHero = weighted(group);
    let wins=0, ties=0;
    for (let i=0; i<samples; i++) {
      const h = pickHero();
      let v = pickVillain();
      // Rejection is cheap for wide ranges. Cap attempts for highly blocked narrow ranges.
      for (let j=0; j<6 && !legal(h,v); j++) v=pickVillain();
      if (!legal(h,v)) v = weighted(vc.filter(candidate => legal(h,candidate)))();
      const full = board.length === 5 ? board : board.concat(ref._drawCards(deck.filter(c => !h.cards.includes(c) && !v.cards.includes(c)), 5-board.length));
      const diff = abBestHandFrom7(h.cards,full).score - abBestHandFrom7(v.cards,full).score;
      if (diff > 0) wins++;
      if (diff === 0) ties++;
      yield ++completed/total;
    }
    rows.push({key, wins, ties, losses:samples-wins-ties, samples, equity:(wins+ties/2)/samples});
  }
  return rows;
}
function* exactShowdown(hero, villain, board) {
  const used = new Set([...hero, ...villain, ...board]);
  if (used.size !== 4 + board.length) throw Error('双方底牌与公共牌不能重复');
  const deck = abBuildDeck().filter(c => !used.has(c));
  const missing = 5 - board.length, n = deck.length;
  const total = missing === 2 ? n*(n-1)/2 : missing === 1 ? n : 1;
  let wins = 0, ties = 0, seen = 0;
  function score(full) {
    const diff = abBestHandFrom7(hero,full).score - abBestHandFrom7(villain,full).score;
    if (diff > 0) wins++;
    if (diff === 0) ties++;
    return ++seen/total;
  }
  if (!missing) yield score(board);
  else for (let i = 0; i < n; i++) {
    if (missing === 1) yield score(board.concat(deck[i]));
    else for (let j = i+1; j < n; j++) yield score(board.concat(deck[i],deck[j]));
  }
  return {wins, ties, losses:total-wins-ties, total};
}
function distribution(rows) {
  const sorted = rows.slice().sort((a,b) => b.equity-a.equity), n = rows.length;
  const mean = rows.reduce((s,r) => s+r.equity,0)/n;
  const buckets = Array(10).fill(0);
  for (const r of rows) buckets[Math.min(9,Math.floor(r.equity*10))]++;
  return {mean, median:(sorted[Math.floor(n/2)].equity+sorted[Math.floor((n-1)/2)].equity)/2,
    std:Math.sqrt(rows.reduce((s,r) => s+(r.equity-mean)**2,0)/n), min:sorted[n-1].equity,
    buckets, top:sorted.slice(0,10)};
}
module.exports = {rangeMap, boardCards, combos, randomValue, simulate, exactShowdown, distribution, scenarios};
