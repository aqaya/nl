'use strict';
const { metrics, periodKey } = require('./stats');
const { QUICK_FOLD, RESIGN } = require('./lib/arena');

const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const boardSize = { preflop: 0, flop: 3, turn: 4, river: 5 };
const actions = ['fold', 'check', 'call', 'raise', 'bet', 'allin'];
const id = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const seq = v => Number.isInteger(v) && v > 0 && v <= 2048;
const page = v => Number.isInteger(v) && v > 0 && v <= 100000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && keys.length === Object.keys(v).length && keys.every(k => Object.hasOwn(v, k));
const instant = v => typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const chips = n => Number.isFinite(n) && n >= 0;
const cards = (v, max) => Array.isArray(v) && v.length <= max && v.every(c => typeof c === 'string' && /^[2-9TJQKA][shdc]$/.test(c));
const stacks = v => object(v) && positions.every(p => chips(v[p]));
const decisionRef = v => exact(v, ['handId', 'seq']) && id(v.handId) && seq(v.seq);
const ownerId = v => typeof v === 'string' && v.trim().length > 0 && Buffer.byteLength(v) <= 128;

function validHand(h) {
  return object(h) && id(h.handId) && instant(h.startedAt) && instant(h.endedAt) && h.endedAt >= h.startedAt &&
    positions.includes(h.heroPos) && Number.isFinite(h.net) && chips(h.pot) && chips(h.blinds?.sb) && chips(h.blinds?.bb) &&
    chips(h.initial?.pot) && cards(h.initial.board, 0) && stacks(h.initial.stacks) && cards(h.board, 5) &&
    Array.isArray(h.seats) && h.seats.length === 6 && new Set(h.seats.map(s => s?.pos)).size === 6 &&
    h.seats.every(s => positions.includes(s?.pos) && chips(s.startStack) && cards(s.holeCards, 2) && s.holeCards.length === 2) &&
    Array.isArray(h.actions) && (seq(h.actions.length) || (h.actions.length === 0 && h.board.length === 0 && [RESIGN, QUICK_FOLD].includes(h.reason))) &&
    h.actions.every((a, i) => a?.seq === i + 1 && positions.includes(a.pos) && typeof a.street === 'string' && Object.hasOwn(boardSize, a.street) && actions.includes(a.action) &&
      chips(a.amount) && cards(a.board, 5) && chips(a.pot) && stacks(a.stacks) && (a.requestId == null || id(a.requestId))) &&
    Array.isArray(h.winners) && h.winners.length > 0 && h.winners.length === new Set(h.winners).size &&
    h.winners.every(p => positions.includes(p) && chips(h.payouts?.[p])) && typeof h.reason === 'string';
}

// Never serialize inference material into replay, including inside optional fields.
function snapshotBytes(h) {
  if (!validHand(h)) return null;
  try {
    const json = JSON.stringify(h, (k, v) => {
      if (/prompt|instruction|^(?:input|messages|output|raw(?:response|output)?|authorization|password|api[_-]?key)$/i.test(k)) throw Error();
      return v;
    });
    return Buffer.byteLength(json) <= 1024 * 1024 ? Buffer.from(json) : null;
  } catch { return null; }
}

function formatter(zone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, calendar: 'iso8601', year: 'numeric', month: '2-digit', day: '2-digit' });
}
function statsFormat(input) {
  if (!['day', 'week', 'month', 'year'].includes(input?.period) || typeof input.timeZone !== 'string' || !input.timeZone || input.timeZone.length > 100) return null;
  try { return formatter(input.timeZone); } catch { return null; }
}
const utc = formatter('UTC');
function periodStart(period, key) {
  if (typeof key !== 'string' || !/^\d{4}(?:-(?:W?\d{2})(?:-\d{2})?)?$/.test(key)) return null;
  const date = new Date((period === 'week' ? `${key.slice(0, 4)}-01-04` : period === 'year' ? `${key}-01-01` : period === 'month' ? `${key}-01` : key) + 'T00:00:00Z');
  if (period === 'week') date.setUTCDate(4 - ((date.getUTCDay() + 6) % 7) + 7 * (Number(key.slice(6)) - 1));
  return Number.isFinite(+date) && periodKey(period, utc, date) === key ? date : null;
}
function opportunityWindow(input) {
  const format = statsFormat(input);
  if (!format || !metrics.includes(input.metric)) return null;
  const { period, from, to, cursor } = input;
  if (cursor !== null && !(exact(cursor, ['handId', 'endedAt']) && id(cursor.handId) && instant(cursor.endedAt))) return null;
  if (from === null && to === null) return { format };
  const start = periodStart(period, from), end = periodStart(period, to);
  if (!start || !end || start > end) return null;
  if (period === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (period === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (period === 'week' ? 7 : 1));
  const lower = new Date(+start - 86400000).toISOString(), upper = new Date(+end + 86400000).toISOString();
  return { format, lower: lower.length === 24 ? lower : null, upper: upper.length === 24 ? upper : null };
}
module.exports = { positions, boardSize, id, seq, page, exact, decisionRef, ownerId, snapshotBytes, statsFormat, opportunityWindow };
