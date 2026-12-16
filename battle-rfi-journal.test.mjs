import test from 'node:test';
import assert from 'node:assert/strict';
import journal from './wechat/miniprogram/exercise/rfi-journal.js';
import drill from './wechat/miniprogram/exercise/rfi-drill.js';

const {readJournal, writeJournal, recordScore} = journal;
const defaults = {round: null, settings: {seats: 6, depth: 100, count: 10, seat: ''}, history: []};
const settings = {seats: 9, depth: 200, count: 5, seat: 'lj'};
const score = {correct: 3, total: 5, seats: 9, depth: 200, seat: 'lj'};
const fresh = () => drill.startRfiRound(6, 100, () => 0.36);
const restore = value => readJournal({getStorageSync: () => value});

function storage() {
  const entries = new Map([['other-feature', 123]]);
  return {entries, getStorageSync: key => entries.get(key), setStorageSync: (key, v) => entries.set(key, v)};
}

function finish(round, hits) {
  for (const [i, q] of round.questions.entries()) {
    drill.answerRfi(round, i < hits ? q.open : !q.open);
    drill.nextRfi(round);
  }
  return round;
}

test('resume a real drill through question, feedback, done and a one-question retry', () => {
  const wx = storage();
  function resume(round, history = []) {
    const state = {round, settings, history};
    assert.equal(writeJournal(wx, state), true);
    const saved = readJournal(wx);
    assert.deepEqual(saved, state);
    return saved.round;
  }
  let round = resume(fresh());
  for (let i = 0; i < round.questions.length; i++) {
    const key = round.questions[i].open;
    drill.answerRfi(round, i ? key : !key);
    round = resume(round);
    drill.nextRfi(round);
    round = resume(round);
  }
  const history = recordScore([], round);
  assert.deepEqual(history, [{correct: 9, total: 10, seats: 6, depth: 100, seat: ''}]);
  const retry = resume(drill.retryRfi(round), history);
  assert.equal(retry.questions.length, 1);
  finish(retry, 1);
  assert.deepEqual(recordScore(history, resume(retry, history)), history);
  resume(null, history);
  assert.equal(wx.entries.size, 2);
  assert.equal(wx.entries.get('other-feature'), 123);
});

test('restore exactly 5/10/20 independent questions or any 1..20 retry questions', () => {
  const round = fresh();
  for (const retryOnly of [true, false]) for (let n = 0; n <= 21; n++) {
    const candidate = {...round, retryOnly, questions: Array.from({length: n}, (_, i) => round.questions[i % 10])};
    assert.deepEqual(restore({round: candidate}).round,
      (retryOnly ? n >= 1 && n <= 20 : [5, 10, 20].includes(n)) ? candidate : null);
  }
});

test('reject damaged rounds but recover intact settings and individual scores', () => {
  const r = fresh(), q = r.questions[0];
  const broken = [
    {seats: 8}, {depth: 50}, {retryOnly: 1}, {index: -1}, {index: 0.5}, {index: 10},
    {questions: {}}, {questions: Array(10)}, {answers: 'false'}, {phase: 'other'}, {index: 1},
    {answers: [true]}, {phase: 'feedback'}, {phase: 'feedback', answers: ['true']},
    {phase: 'feedback', answers: Array(1)}, {phase: 'feedback', index: 9, answers: Array(10).fill(true)},
    {phase: 'done', index: 9}, {phase: 'done', answers: Array(10).fill(true)},
    ...[null, {...q, seat: 'bb'}, {...q, seat: 'mp'}, {...q, seat: 'toString'}, {...q, hand: 'AAs'},
      {...q, hand: 'KAo'}, {...q, hand: 'AK'}, {...q, open: 1}, {...q, open: !q.open}]
      .map(first => ({questions: [first, ...r.questions.slice(1)]}))
  ];
  for (const patch of broken) {
    const round = {...r, ...patch};
    assert.deepEqual(restore({round, settings, history: [null, {...score, correct: 6}, score]}),
      {round: null, settings, history: [score]}, JSON.stringify(patch));
  }
});

test('recover settings independently and discard malformed history entries', () => {
  const round = fresh();
  for (const [patch, expected] of [
    [{seat: 'bb'}, {seat: ''}], [{seats: 6}, {seats: 6, seat: ''}],
    [{seats: '9'}, {seats: 6, seat: ''}], [{count: 6}, {count: 10}], [{depth: 50}, {depth: 100}]
  ]) {
    assert.deepEqual(restore({round, settings: {...settings, ...patch}, history: 'broken'}),
      {round, settings: {...settings, ...expected}, history: []});
  }
  const invalid = [{total: 7}, {correct: -1}, {correct: 1.5}, {seats: 5}, {depth: 50}, {seat: 'bb'}];
  assert.deepEqual(restore({history: [...invalid.map(p => ({...score, ...p})), ...Array(10).fill(score)]}).history,
    Array(8).fill(score));
});

test('keep the latest eight completions, infer single seat, never mutate caller history', () => {
  const round = drill.startRfiRound(9, 200, () => 0.36);
  const range = drill.rfiRange(9, 200, 'lj');
  round.questions = round.questions.map(({hand}) => ({seat: 'lj', hand, open: range.has(hand)}));
  let history = [];
  for (let i = 0; i <= 10; i++) {
    const next = finish({...round, answers: []}, i);
    history = recordScore(Object.freeze(history), next);
  }
  assert.deepEqual(history, Array.from({length: 8}, (_, i) => ({...score, correct: 10 - i, total: 10})));
  for (const ignored of [round, {...round, phase: 'done'}, null]) {
    const copy = recordScore(history, ignored);
    assert.deepEqual(copy, history);
    assert.notStrictEqual(copy, history);
  }
});

test('missing, corrupted or inaccessible storage never prevents in-memory play', () => {
  for (const raw of ['', null, undefined, 42, '{bad json', []]) assert.deepEqual(restore(raw), defaults);
  const r = fresh();
  for (const wx of [null, {}, {
    getStorageSync() { throw Error('access denied'); },
    setStorageSync() { throw Error('quota exceeded'); }
  }]) {
    assert.deepEqual(readJournal(wx), defaults);
    assert.equal(writeJournal(wx, {round: r, settings, history: []}), false);
  }
  assert.equal(recordScore([], finish(r, 4))[0].correct, 4);
});
