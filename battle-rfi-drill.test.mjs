import test from 'node:test';
import assert from 'node:assert/strict';
import drill from './wechat/miniprogram/exercise/rfi-drill.js';
import charts from './wechat/miniprogram/lib/range-charts.js';
import parser from './wechat/miniprogram/lib/range.js';

for (const seats of [6,9]) for (const depth of [100,150,200]) {
  test(`${seats} seats, ${depth} BB: unrevealed questions, positional scores and exact retry set`, () => {
    const round = drill.startRfiRound(seats,depth,()=>0.36), first = drill.rfiView(round);
    assert.equal(new Set(round.questions.map(q=>q.hand)).size,10);
    assert.equal(new Set(round.questions.map(q=>q.seat)).size,seats-1);
    assert.equal(round.questions.filter(q=>q.open).length,5);
    assert.equal(first.feedback,'');assert.deepEqual(first.positions,[]);assert.ok(!('questions' in first || 'open' in first));
    const missed = [];
    for (const [i,q] of round.questions.entries()) {
      assert.notEqual(q.seat,'bb');assert.equal(drill.rfiView(round).number,i+1);
      const range = drill.rfiRange(seats,depth,q.seat);
      assert.equal(q.open,range.has(q.hand));
      if (depth===100) assert.deepEqual(range,parser.parseRangeString(charts.OPEN_RANGES[`${seats}max-100bb`][q.seat]));
      if (i%3===0) missed.push(q);
      drill.nextRfi(round);assert.equal(round.index,i);
      drill.answerRfi(round,i%3===0 ? !q.open : q.open);drill.answerRfi(round,q.open);
      assert.equal(round.answers.length,i+1);assert.ok(drill.rfiView(round).feedback.includes(q.hand));drill.nextRfi(round);
    }
    const done = drill.rfiView(round);assert.equal(done.phase,'done');assert.equal(done.wrong,4);assert.equal(done.correct,6);
    const rates = done.positions.map(p=>p.correct/p.total);assert.deepEqual(rates,[...rates].sort((a,b)=>a-b));
    const retry = drill.retryRfi(round);assert.deepEqual(retry.questions,missed);assert.ok(drill.rfiView(retry).retryOnly);
    for (const q of retry.questions) {drill.answerRfi(retry,q.open);drill.nextRfi(retry);}
    assert.equal(drill.rfiView(retry).correct,4);assert.strictEqual(drill.retryRfi(retry),retry);assert.deepEqual(drill.rfiView(round),done);
  });
}

for (const seats of [6,9]) for (const count of [5,10,20]) {
  test(`${seats} seats, ${count} questions: balanced rounds for one or all positions`, () => {
    const positions = Object.keys(charts.OPEN_RANGES[`${seats}max-100bb`]).filter(p => p !== 'bb');
    for (const seat of ['',...positions]) for (const depth of [100,150,200]) {
      const {questions} = drill.startRfiRound(seats,depth,()=>0.99,{count,seat});
      assert.equal(questions.length,count);
      assert.equal(new Set(questions.map(q => q.hand)).size,count);
      assert.ok(Math.abs(2*questions.filter(q => q.open).length-count) <= 1);
      for (const q of questions) {
        assert.ok(positions.includes(q.seat));
        assert.match(q.hand,/^[AKQJT2-9]{2}[so]?$/);
        assert.equal(q.open,drill.rfiRange(seats,depth,q.seat).has(q.hand));
        if (seat) assert.equal(q.seat,seat);
      }
      if (!seat) for (let i=0;i<count;i+=positions.length) {
        const cycle = questions.slice(i,i+positions.length);
        assert.equal(new Set(cycle.map(q => q.seat)).size,cycle.length);
      }
    }
  });
}

test('omitted and partial options default to ten questions and all positions', () => {
  const start = options => drill.startRfiRound(6,100,()=>0.36,options).questions;
  for (const options of [undefined,{}, {count:10}, {seat:''}]) {
    assert.deepEqual(start(options),start({count:10,seat:''}));
  }
  assert.equal(start({seat:'co'}).length,10);
  for (const options of [{seat:'bb'},{seat:'lj'},{count:15}]) assert.throws(() => start(options),RangeError);
});

test('an exhausted single-seat class fills from the other class without repeating or mislabeling hands', t => {
  const chart = charts.OPEN_RANGES['9max-100bb'], original = chart.utg;
  t.after(() => { chart.utg = original; });
  chart.utg = 'AA, KK';
  const {questions} = drill.startRfiRound(9,100,()=>0,{count:20,seat:'utg'});
  assert.equal(questions.length,20);
  assert.equal(new Set(questions.map(q => q.hand)).size,20);
  assert.equal(questions.filter(q => q.open).length,2);
  for (const q of questions) {
    assert.equal(q.seat,'utg');
    assert.match(q.hand,/^[AKQJT2-9]{2}[so]?$/);
    assert.equal(q.open,['AA','KK'].includes(q.hand));
  }
});
