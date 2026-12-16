import test from 'node:test';
import assert from 'node:assert/strict';
import drill from './wechat/miniprogram/exercise/rfi-drill.js';
import charts from './wechat/miniprogram/lib/range-charts.js';
import report from './wechat/miniprogram/exercise/rfi-report.js';

const {reportRfi} = report;
const labels = ['对子', '同花非对子', '非同花非对子'];
const families = (...counts) => labels.map((label, i) => ({label, total:counts[i][0], correct:counts[i][1]}));
const empty = {answered:0, accuracy:0, streak:0, bestStreak:0, wide:0, tight:0, rows:[],
  families:families([0,0], [0,0], [0,0])};

function play(choices = []) {
  const round = {questions:[
    {seat:'utg', hand:'AA', open:true}, {seat:'btn', hand:'72o', open:false},
    {seat:'utg', hand:'32s', open:false}, {seat:'co', hand:'AKo', open:true},
    {seat:'sb', hand:'A5s', open:true}
  ], answers:[], index:0, phase:'question'};
  for (const choice of choices) {
    drill.nextRfi(round);
    drill.answerRfi(round, choice);
  }
  return round;
}

test('无作答不透露题目或答案', () => {
  assert.deepEqual(reportRfi(play()), empty);
});

test('部分作答只统计已答题，进入下一题不改变报告', () => {
  const round = play([true, false, true]);
  const expected = {answered:3, accuracy:67, streak:0, bestStreak:2, wide:1, tight:0, rows:[
    {number:1, seatLabel:charts.seatLabels.utg, hand:'AA', choice:'开池', expected:'开池', correct:true},
    {number:2, seatLabel:charts.seatLabels.btn, hand:'72o', choice:'弃牌', expected:'弃牌', correct:true},
    {number:3, seatLabel:charts.seatLabels.utg, hand:'32s', choice:'开池', expected:'弃牌', correct:false}
  ], families:families([1,1], [1,0], [1,1])};
  assert.deepEqual(reportRfi(round), expected);
  drill.nextRfi(round);
  assert.deepEqual(reportRfi(round), expected);
});

test('答完末题立即计入家族、准确率与当前连对', () => {
  const round = play([true, false, true, false, true]);
  assert.equal(round.phase, 'done');
  const {rows, ...stats} = reportRfi(round);
  assert.deepEqual(stats, {answered:5, accuracy:60, streak:1, bestStreak:2, wide:1, tight:1,
    families:families([1,1], [2,1], [2,1])});
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[4], {number:5, seatLabel:charts.seatLabels.sb, hand:'A5s', choice:'开池', expected:'开池', correct:true});
});

test('错题重练重新编号和计分，不改变原轮报告', () => {
  const round = play([true, false, true, false, true]);
  const original = reportRfi(round);
  const retry = drill.retryRfi(round);
  assert.deepEqual(reportRfi(retry), empty);
  drill.answerRfi(retry, false);
  assert.deepEqual(reportRfi(retry), {answered:1, accuracy:100, streak:1, bestStreak:1, wide:0, tight:0,
    rows:[{number:1, seatLabel:charts.seatLabels.utg, hand:'32s', choice:'弃牌', expected:'弃牌', correct:true}],
    families:families([0,0], [1,1], [0,0])});
  assert.deepEqual(reportRfi(round), original);
});
