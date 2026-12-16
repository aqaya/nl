const {seatLabels} = require('../lib/range-charts');

function reportRfi({questions, answers}) {
  const families = ['对子', '同花非对子', '非同花非对子'].map(label => ({label, total:0, correct:0}));
  let hits = 0, streak = 0, bestStreak = 0, wide = 0, tight = 0;
  const rows = answers.map((answer, i) => {
    const {seat, hand, open} = questions[i];
    const correct = answer === open;
    const family = families[hand.length === 2 ? 0 : hand.endsWith('s') ? 1 : 2];
    family.total++;
    if (correct) {
      family.correct++;
      hits++;
      bestStreak = Math.max(bestStreak, ++streak);
    } else {
      streak = 0;
      if (answer) wide++;
      else tight++;
    }
    return {number:i + 1, seatLabel:seatLabels[seat], hand,
      choice:answer ? '开池' : '弃牌', expected:open ? '开池' : '弃牌', correct};
  });
  const answered = rows.length;
  return {answered, accuracy:answered ? Math.round(100 * hits / answered) : 0,
    streak, bestStreak, wide, tight, rows, families};
}

module.exports = {reportRfi};
