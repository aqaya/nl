import assert from 'node:assert/strict';
import test from 'node:test';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';
import key from './wechat/cloudfunctions/poker/lib/course-key.js';

function deal(stage, wager = 100) {
  const board = (stage === 3 ? ['9s','6s','2h','4d','Qs'] : ['Kd','9c','4h','2s','Jd']).slice(0, [0,4,3,5,5,3,3,5,5][stage]);
  if (stage === 1) board[3] = '9h';
  const hand = {heroCards:['As','Kh'], board, open:2.5,
    menus:stage === 8 ? [[40,80],[50,100],[33,75]] : stage === 4 ? [] : [[40,80]],
    ...({4:{range:['AQs','AA','JJ'], wager}, 6:{depth:250,threeBet:10}, 7:{samples:30,folds:5}}[stage])};
  return course.deal({stage,anchor:'As'}, JSON.stringify(hand));
}
function answerKey(stage) {
  const count = stage === 4 ? 2 : 3;
  return Array.from({length:stage === 8 ? 5 : 1}, (_, slot) => ({
    recommended:1 + slot % (count - 1), explanation:`依据-${slot}`, takeaway:`要点-${slot}`,
    comparisons:Array.from({length:count}, (_, chosen) => `对照-${slot}-${chosen}`),
  }));
}
const act = (s, amount) => course.act(s, {action:'answer', amount});
const expected = (entry, choices, chosen) => ({recommended:choices[entry.recommended], explanation:entry.explanation,
  comparison:entry.comparisons[chosen], takeaway:entry.takeaway});

function unreleased(s) {
  const v = course.view(s);
  assert.equal(s.solutions, undefined);
  assert.equal(v.solution, undefined);
  assert.equal(v.feedback, '');
  assert.doesNotMatch(JSON.stringify(v), /依据-|对照-|要点-|recommended|answerKey/);
  return v.question;
}

test('single-decision keys validate at publication and grade each possible selection', () => {
  for (let stage = 1; stage <= 7; stage++) {
    const k = answerKey(stage), fresh = deal(stage);
    assert.deepEqual(key.validate(fresh, k), k);
    for (let chosen = 0; chosen < k[0].comparisons.length; chosen++) {
      const s = structuredClone(fresh), q = unreleased(s);
      assert.throws(() => key.grade(s, k));
      act(s, chosen);
      unreleased(s);
      assert.equal(key.grade(s, k), s);
      const done = course.view(s);
      assert.equal(done.phase, 'done');
      assert.deepEqual(done.solution, expected(k[0], q.choices, chosen));
      assert.equal(done.selection, q.choices[chosen]);
      assert.throws(() => key.grade(s, k));
    }
  }
});

test('stage 8: all 81 paths withhold solutions, then use the submitted line and its actual BB labels', () => {
  const k = answerKey(8), fresh = deal(8), before = structuredClone(fresh);
  assert.deepEqual(key.validate(fresh, k), k);
  assert.deepEqual(fresh, before);
  for (let path = 0; path < 81; path++) {
    const s = structuredClone(fresh), solutions = [], feedback = [];
    for (let street = 0; street < 4; street++) {
      assert.throws(() => key.grade(s, k));
      const q = unreleased(s), visible = [0,3,4,5][street];
      assert.deepEqual(q.board, s.hand.board.slice(0, visible));
      for (const card of s.hand.board.slice(visible)) assert.ok(!JSON.stringify(course.view(s)).includes(card));
      const chosen = Math.floor(path / 3 ** street) % 3;
      const riverLead = street === 3 && q.choices[0] === '弃牌';
      if (street === 3) assert.equal(riverLead, s.answers[2] === 0);
      const entry = k[street === 3 && !riverLead ? 4 : street];
      const sol = expected(entry, q.choices, chosen);
      solutions.push(sol);
      feedback.push(`${['翻前','翻牌','转牌','河牌'][street]}：你选「${q.choices[chosen]}」，推荐「${sol.recommended}」。${sol.explanation}\n对比：${sol.comparison}\n要点：${sol.takeaway}`);
      act(s, chosen);
    }
    assert.equal(s.phase, 'review');
    unreleased(s);
    assert.equal(key.grade(s, k), s);
    assert.deepEqual(s.solutions, solutions);
    const done = course.view(s);
    assert.equal(done.phase, 'done');
    assert.deepEqual(done.solution, solutions[3]);
    for (let i=0;i<4;i++) {
      const slot=i===3 && s.answers[2]!==0 ? 4 : i;
      assert.deepEqual(done.reviewSteps[i].options.map(o=>o.note), k[slot].comparisons);
      assert.equal(done.reviewSteps[i].selection,done.reviewSteps[i].options[s.answers[i]].label);
    }
    assert.equal(done.examples.length,2);
    assert.equal(done.feedback, feedback.join('\n\n'));
  }
});

test('validate and grade reject malformed keys, even an unplayed river or unselected comparison', () => {
  const fresh = deal(8), pending = structuredClone(fresh);
  for (const chosen of [0,0,0,0]) act(pending, chosen);
  function reject(k) {
    assert.throws(() => key.validate(fresh, k));
    const before = structuredClone(pending);
    assert.throws(() => key.grade(pending, k));
    assert.deepEqual(pending, before);
  }
  for (const k of [null, {}, '[]', [], answerKey(8).slice(1), [...answerKey(8), null], Array(5)]) reject(k);
  const malformed = [
    e => { delete e.explanation; }, e => { e.extra = 1; },
    ...[-1,3,0.5,'0',null].map(n => e => { e.recommended = n; }),
    e => { e.explanation = null; }, e => { e.explanation = '界'.repeat(80) + 'x'; },
    e => { e.takeaway = '  '; }, e => { e.takeaway = '界'.repeat(40) + 'x'; },
    e => { e.comparisons = 'abc'; }, e => { e.comparisons.pop(); }, e => { e.comparisons.push('extra'); },
    e => { delete e.comparisons[2]; }, e => { e.comparisons[2] = {}; },
    e => { e.comparisons[2] = '界'.repeat(60) + 'x'; },
  ];
  for (let slot = 0; slot < 5; slot++) {
    for (const mutate of malformed) {
      const k = answerKey(8);
      mutate(k[slot]); reject(k);
    }
    const k = answerKey(8); k[slot] = null; reject(k);
  }
  const max = answerKey(8).map(e => ({...e, explanation:'界'.repeat(80), takeaway:'界'.repeat(40), comparisons:Array(3).fill('界'.repeat(60))}));
  assert.deepEqual(key.validate(fresh, max), max);
  assert.equal(key.grade(pending, max).phase, 'done');
});

test('catcher keys must agree with actual call EV; either decision is valid at break-even', () => {
  for (const [wager, edge] of [[40,1],[100,0],[150,-1]]) {
    const fresh = deal(4, wager);
    assert.equal(fresh.math.edge, edge);
    for (const rec of [0,1]) {
      const k = answerKey(4), s = structuredClone(fresh);
      k[0].recommended = rec;
      act(s, 1 - rec);
      if (edge && rec !== Number(edge > 0)) {
        assert.throws(() => key.validate(fresh, k));
        assert.throws(() => key.grade(s, k));
        unreleased(s);
      } else {
        assert.deepEqual(key.validate(fresh, k), k);
        assert.equal(key.grade(s, k).phase, 'done');
      }
    }
    assert.throws(() => key.validate(fresh, answerKey(2)));
  }
});
