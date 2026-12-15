'use strict';

// Server only: never attach the answer key (including the unplayed river) to state.
const course = require('./exercise-course');
const fields = ['recommended', 'explanation', 'comparisons', 'takeaway'];

function requireArray(value, length) {
  if (!Array.isArray(value) || value.length !== length || Object.keys(value).length !== length) {
    throw new TypeError('课程答案数组长度或字段不符。');
  }
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError('课程答案数组缺项。');
  }
}
function checkText(text, max) {
  // Match review's UTF-8 budget including JSON escaping, so any published
  // rationale can also be rendered when the player selects that option.
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(JSON.stringify(text)) - 2 > max) {
    throw new TypeError('课程点评为空或超长。');
  }
}
const option = (n, count) => Number.isInteger(n) && n >= 0 && n < count;

function validate(state, answerKey) {
  const {stage} = state;
  if (!Number.isInteger(stage) || stage < 1 || stage > 8) throw new TypeError('课程阶段无效。');
  const count = stage === 4 ? 2 : 3;
  requireArray(answerKey, stage === 8 ? 5 : 1);
  for (const entry of answerKey) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== fields.length ||
        !fields.every(k => Object.hasOwn(entry, k)) || !option(entry.recommended, count)) {
      throw new TypeError('课程答案字段或推荐选项无效。');
    }
    if (stage === 4) {
      const edge = state.math?.edge;
      if (![-1, 0, 1].includes(edge) || (edge !== 0 && entry.recommended !== Number(edge > 0))) {
        throw new TypeError('推荐与实际组合权益和跟注价格不符。');
      }
    }
    checkText(entry.explanation, 240);
    checkText(entry.takeaway, 120);
    requireArray(entry.comparisons, count);
    for (const text of entry.comparisons) checkText(text, 180);
  }
  return answerKey;
}

function grade(state, answerKey) {
  if (state.phase !== 'review') throw new Error('须先完成全部决定。');
  const {stage, answers} = state;
  requireArray(answers, stage === 8 ? 4 : 1);
  validate(state, answerKey); // Recheck stored data, even the branch not taken.
  const notes = [];
  const solutions = answers.map((chosen, i) => {
    if (!option(chosen, stage === 4 ? 2 : 3)) throw new TypeError('已提交的选项无效。');
    // Slots 3 and 4 are respectively facing a lead and checked to on the river.
    const slot = i === 3 && answers[2] !== 0 ? 4 : i;
    const {recommended, explanation, comparisons, takeaway} = answerKey[slot];
    notes.push(comparisons.slice());
    return {recommended, explanation, comparison:comparisons[chosen], takeaway};
  });
  // review resolves each index against that street's choices on the actual line.
  course.review(state, JSON.stringify({solutions}));
  state.optionNotes = notes;
  state.examples = require('./course-examples').examples(state);
  return state;
}

module.exports = {validate, grade};
