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
