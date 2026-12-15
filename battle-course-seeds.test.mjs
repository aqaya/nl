import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';
import cards from './wechat/cloudfunctions/poker/lib/cards.js';

const bank = JSON.parse(readFileSync(new URL('./wechat/cloudfunctions/poker/lib/course-seeds.json', import.meta.url)));
const { abBestHandFrom7: best, abBuildDeck, abHoleCardsToKey, abRankIndex } = cards;
const deal = ({ stage, question }) => course.deal({ stage, anchor: question.heroCards[0] }, JSON.stringify(question));
const stageRows = stage => bank.filter(row => row.stage === stage);

// Ignore open sizes, menu order and literal card identities. Look for repeated
// teaching textures: pair position, board pairing, flush density and how the
// hero's made hand changes on each street. Flop and hole order do not matter.
function texture({ heroCards: h, board }) {
  const pocket = h[0][0] === h[1][0];
  const result = [pocket ? 'pair' : h[0][1] === h[1][1] ? 'suited' : 'offsuit'];
  for (let n = 3; n <= board.length; ++n) {
    const b = board.slice(0, n), ranks = b.map(abRankIndex);
    const pairs = h.filter(c => ranks.includes(abRankIndex(c)) || pocket)
      .map(c => ranks.filter(rank => rank > abRankIndex(c)).length).sort();
    const flushDensity = hand => Math.max(...'shdc'.split('').map(s => hand.filter(c => c[1] === s).length));
    result.push([best(h, b).cat, pairs, new Set(ranks).size, flushDensity(b), flushDensity([...h, ...b])]);
  }
  return JSON.stringify(result);
}

// Rank-only distance, ignoring permutations within the flop or hole cards.
function sharedRanks(a, b) {
  const remaining = b.map(c => c[0]);
  return a.filter(c => {
    const i = remaining.indexOf(c[0]);
    return i >= 0 && remaining.splice(i, 1).length;
  }).length;
}

test('all 48 seeds have the exact deal schema, stable IDs and distinct within-stage scenarios', () => {
  assert.equal(bank.length, 48);
  for (let stage = 1; stage <= 8; ++stage) {
    const rows = stageRows(stage), seen = new Set();
    assert.deepEqual(rows.map(r => r.id).sort(), Array.from({ length: 6 }, (_, i) => `s${stage}-0${i + 1}`));
    for (const [i, row] of rows.entries()) {
      assert.deepEqual(Object.keys(row).sort(), ['id', 'question', 'stage']);
      assert.deepEqual(deal(row).hand, row.question);
      const q = row.question, key = texture(q);
      assert.ok(!seen.has(key), `repeated teaching texture: ${row.id}`);
      seen.add(key);
      for (const { id, question: other } of rows.slice(0, i)) {
        const same = sharedRanks(q.heroCards, other.heroCards) + sharedRanks(q.board.slice(0, 3), other.board.slice(0, 3))
          + q.board.slice(3).filter((c, j) => c[0] === other.board[j + 3][0]).length;
        assert.ok(q.board.length + 2 - same >= 2, `rank clone: ${id} / ${row.id}`);
      }
      for (const [a, b] of q.menus) assert.ok(Math.abs(a - b) >= 10, row.id);
      if (stage === 1) {
        const flop = q.board.slice(0, 3), turn = q.board[3];
        assert.ok(flop.every(c => abRankIndex(c) < abRankIndex(turn)) || flop.some(c => c[0] === turn[0])
          || flop.filter(c => c[1] === turn[1]).length === 2, row.id);
      }
      if (stage === 5) assert.match(course.view(deal(row)).question.context, /翻牌 BB、CO 依次过牌，三人仍在局/);
    }
  }
});

test('catchers span different prices and both profitable and unprofitable calls after blockers', () => {
  const decisions = new Set(), prices = new Set();
  for (const { question: q } of stageRows(4)) {
    const live = abBuildDeck().filter(c => ![...q.board, ...q.heroCards].includes(c));
    const score = best(q.heroCards, q.board).score;
    let win = 0, loss = 0, tie = 0;
    for (let i = 0; i < live.length; ++i) for (const card of live.slice(i + 1)) {
      const hand = [live[i], card];
      if (!q.range.includes(abHoleCardsToKey(hand))) continue;
      const theirs = best(hand, q.board).score;
      if (theirs < score) ++win; else if (theirs > score) ++loss; else ++tie;
    }
    assert.ok(win && loss);
    const flopPot = 2 * q.open + 0.5, riverPot = flopPot + 2 * (Math.round(flopPot * 5) / 10);
    const bet = Math.round(riverPot * q.wager / 10) / 10;
    const ev = (win + tie / 2) / (win + loss + tie) * (riverPot + 2 * bet) - bet;
    assert.ok(Math.abs(ev) > 0.01, 'avoid a rounding-dependent breakeven exercise');
    decisions.add(Math.sign(ev)); prices.add(q.wager);
  }
  assert.equal(decisions.size, 2); assert.equal(prices.size, 6);
});

test('opponent samples represent distinct tendencies on both sides', () => {
  const rates = stageRows(7).map(({ question: q }) => q.folds / q.samples);
  assert.equal(new Set(rates).size, 6);
  assert.ok(rates.some(r => r <= 0.25) && rates.some(r => r >= 0.75));
});

test('each full hand reveals only its visible board and supports both river lines', () => {
  for (const row of stageRows(8)) for (const turn of [0, 2]) {
    const s = deal(row);
    for (const [street, choice] of [1, 1, turn, 1].entries()) {
      const q = course.view(s).question;
      assert.deepEqual(q.board, row.question.board.slice(0, [0, 3, 4, 5][street]));
      if (street === 3) assert.equal(q.choices[0], turn ? '过牌' : '弃牌');
      course.act(s, { action: 'answer', amount: choice });
    }
    assert.equal(s.phase, 'review');
  }
});
