const {OPEN_RANGES} = require('../lib/range-charts');
const {RANKS, handKey} = require('../lib/range-board');
const {rfiRange} = require('./rfi-drill');

const STORAGE_KEY = 'poker.exercise.rfi.journal.v1';
const HISTORY_LIMIT = 8;
const SEATS = [6, 9], DEPTHS = [100, 150, 200], COUNTS = [5, 10, 20];
const hands = new Set(RANKS.flatMap((_, i) => RANKS.map((_, j) => handKey(i, j))));

function validSeat(seats, seat) {
  return typeof seat === 'string' && seat !== 'bb' &&
    Object.prototype.hasOwnProperty.call(OPEN_RANGES[`${seats}max-100bb`], seat);
}

function cleanSettings(value) {
  const s = value || {};
  const seats = SEATS.includes(s.seats) ? s.seats : 6;
  return {seats, depth: DEPTHS.includes(s.depth) ? s.depth : 100,
    count: COUNTS.includes(s.count) ? s.count : 10, seat: validSeat(seats, s.seat) ? s.seat : ''};
}

function cleanRound(value) {
  if (!value) return null;
  const {seats, depth, questions, answers, index, phase, retryOnly} = value;
  if (!SEATS.includes(seats) || !DEPTHS.includes(depth) || typeof retryOnly !== 'boolean' ||
      !Array.isArray(questions) || !Array.isArray(answers)) return null;
  const n = questions.length;
  if (n < 1 || n > 20 || (!retryOnly && !COUNTS.includes(n)) ||
      !Number.isInteger(index) || index < 0 || index >= n) return null;

  // The last answer goes straight to done, never through feedback.
  const consistent = (phase === 'question' && answers.length === index) ||
    (phase === 'feedback' && answers.length === index + 1 && index < n - 1) ||
    (phase === 'done' && answers.length === n && index === n - 1);
  if (!consistent) return null;
  for (const answer of answers) if (typeof answer !== 'boolean') return null;

  const ranges = new Map(), checked = [];
  for (const q of questions) {
    if (!q || !validSeat(seats, q.seat) || !hands.has(q.hand)) return null;
    if (!ranges.has(q.seat)) ranges.set(q.seat, rfiRange(seats, depth, q.seat));
    if (q.open !== ranges.get(q.seat).has(q.hand)) return null;
    checked.push({seat: q.seat, hand: q.hand, open: q.open});
  }
  return {seats, depth, questions: checked, answers: answers.slice(), index, phase, retryOnly};
}

// Newest first. Discard damaged rows without losing older, valid results.
function cleanHistory(history) {
  const rows = [];
  if (Array.isArray(history)) for (const row of history) {
    if (!row) continue;
    const {correct, total, seats, depth, seat} = row;
    if (COUNTS.includes(total) && Number.isInteger(correct) && correct >= 0 && correct <= total &&
        SEATS.includes(seats) && DEPTHS.includes(depth) && (seat === '' || validSeat(seats, seat))) {
      rows.push({correct, total, seats, depth, seat});
      if (rows.length === HISTORY_LIMIT) break;
    }
  }
  return rows;
}

function recordScore(history, round) {
  const rows = cleanHistory(history);
  if (!round || round.phase !== 'done' || round.retryOnly) return rows;
  const done = cleanRound(round);
  if (!done) return rows;
  const {questions, answers, seats, depth} = done;
  const correct = questions.reduce((n, q, i) => n + Number(q.open === answers[i]), 0);
  const seat = questions.every(q => q.seat === questions[0].seat) ? questions[0].seat : '';
  return [{correct, total: questions.length, seats, depth, seat}, ...rows].slice(0, HISTORY_LIMIT);
}

function snapshot(value) {
  const {round, settings, history} = value || {};
  return {round: cleanRound(round), settings: cleanSettings(settings), history: cleanHistory(history)};
}

function readJournal(wx) {
  try { return snapshot(wx.getStorageSync(STORAGE_KEY)); }
  catch (_) { return snapshot(null); }
}

function writeJournal(wx, value) {
  try {
    wx.setStorageSync(STORAGE_KEY, snapshot(value));
    return true;
  } catch (_) { return false; }
}

module.exports = {readJournal, writeJournal, recordScore};
