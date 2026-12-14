const AB_RANK_ORDER = '23456789TJQKA';

const AB_SUITS = ['s','h','d','c'];

const RANKS = ['A','K','Q','J','T','9','8','7','6','5','4','3','2'];

const abBB = n => Math.round(n * 10) / 10;

function abBuildDeck() {
  const deck = [];
  for (const r of AB_RANK_ORDER) for (const s of AB_SUITS) deck.push(r + s);
  return deck;
}

function abShuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function abHoleCardsToKey(holeCards) {
  if (!Array.isArray(holeCards) || holeCards.length < 2) return null;
  const c1 = holeCards[0], c2 = holeCards[1];
  if (!c1 || !c2) return null;
  const r1 = c1[0], s1 = c1[1];
  const r2 = c2[0], s2 = c2[1];
  if (r1 === r2) return r1 + r2;
  const i1 = RANKS.indexOf(r1);
  const i2 = RANKS.indexOf(r2);
  if (i1 === -1 || i2 === -1) return null;
  const [bigR, smallR] = i1 < i2 ? [r1, r2] : [r2, r1];
  const suf = s1 === s2 ? 's' : 'o';
  return bigR + smallR + suf;
}

function abRankIndex(c) { return AB_RANK_ORDER.indexOf(c[0]); }

function abSuit(c) { return c[1]; }

function abEval5(cards) {
  // cards: array of 5 strings like 'Ah'. Returns {rank: number, kickers: [r,r,r,r,r], desc: string}
  const ranks = cards.map(abRankIndex).sort((a,b) => b-a);
  const suits = cards.map(abSuit);
  const isFlush = suits.every(s => s === suits[0]);
  const uniqueRanks = [...new Set(ranks)].sort((a,b) => b-a);
  // Straight detection
  let isStraight = false;
  let straightHigh = 0;
  if (uniqueRanks.length === 5) {
    if (uniqueRanks[0] - uniqueRanks[4] === 4) { isStraight = true; straightHigh = uniqueRanks[0]; }
    // Wheel A-2-3-4-5
    if (uniqueRanks[0] === 12 && uniqueRanks[1] === 3 && uniqueRanks[2] === 2 && uniqueRanks[3] === 1 && uniqueRanks[4] === 0) {
      isStraight = true; straightHigh = 3; // 5-high straight
    }
  }
  // Counts
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const countVals = Object.values(counts).sort((a,b) => b-a);
  const countRanks = Object.entries(counts).map(([r,c]) => [parseInt(r), c]).sort((a,b) => b[1]-a[1] || b[0]-a[0]);

  const cat = (() => {
    if (isFlush && isStraight) return straightHigh === 12 ? 9 : 8; // straight flush / royal
    if (countVals[0] === 4) return 7; // four of a kind
    if (countVals[0] === 3 && countVals[1] === 2) return 6; // full house
    if (isFlush) return 5;
    if (isStraight) return 4;
    if (countVals[0] === 3) return 3; // three of a kind
    if (countVals[0] === 2 && countVals[1] === 2) return 2; // two pair
    if (countVals[0] === 2) return 1; // one pair
    return 0; // high card
  })();
  const kickers = isStraight ? [straightHigh] : countRanks.map(([r]) => r);
  const score = cat * 1e10 + kickers.reduce((sum, rank, i) => sum + rank * 13 ** (4 - i), 0);
  const labels = ['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺','皇家同花顺'];
  return { cat, score, desc: `${labels[cat]} (${ranks.map(r => AB_RANK_ORDER[r]).join('')})` };
}

function _abPartialHandDesc(cards) {
  const order = AB_RANK_ORDER;
  const rs = cards.map(c => c[0].toUpperCase()).sort((a, b) => order.indexOf(b) - order.indexOf(a));
  if (cards.length === 2) {
    const [high, low] = rs.map(rank => order.indexOf(rank));
    if (high === low) return { cat: 1, score: 169 + high, desc: `对子 ${rs.join('')}` };
    const score = high * 13 + low;
    return { cat: 0, score, desc: `${cards[0][1] === cards[1][1] ? '同花' : '高牌'} ${rs.join('')}` };
  }
  return { cat: 0, score: 0, desc: `底牌 ${rs.join('')}` };
}

function abBestHandFrom7(hole, board) {
  const all = (hole || []).concat(board || []);
  const n = all.length;
  let best = null;
  // 枚举 2^n 个位掩码，取出所有恰好 5 张的组合（n=7 时即 C(7,5)=21 种）
  for (let i = 0; i < (1 << n); i++) {
    const c = [];
    for (let j = 0; j < n; j++) {
      if (i & (1 << j)) c.push(all[j]);
    }
    if (c.length !== 5) continue;
    const e = abEval5(c);
    if (!best || e.score > best.score) best = e;
  }
  return best || _abPartialHandDesc(all);
}

function _calcBattleSidePots(seats) {
  const sortedContribs = [...new Set(seats.map(s => s.totalContrib))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of sortedContribs) {
    if (lvl <= prev) continue;
    const contributors = seats.filter(s => s.totalContrib >= lvl);
    const eligible = contributors.filter(s => !s.folded).map(s => s.pos);
    const amount = abBB((lvl - prev) * contributors.length);
    const last = pots[pots.length - 1];
    if (contributors.length === 1) {
      pots.push({ amount, refund: contributors[0].pos });
    } else if (last && (eligible.length === 0 || last.eligible.length === eligible.length)) {
      last.amount = abBB(last.amount + amount);
    } else {
      pots.push({ amount, eligible });
    }
    prev = lvl;
  }
  return pots;
}

module.exports = {abBuildDeck, abShuffle, abHoleCardsToKey, abRankIndex, abSuit, abEval5, _abPartialHandDesc, abBestHandFrom7, _calcBattleSidePots};
