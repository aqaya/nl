import test from 'node:test';
import assert from 'node:assert/strict';
import { createStatsAccumulator } from './battle-stats.mjs';

// Same preflop capture format as the table, omitting cards and other fields
// that the counters must not consult. Amounts on calls are incremental.
const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
function hand(heroPos, line, net = 0, caps = {}, endedAt = '2026-12-08T12:00:00Z') {
  const seats = positions.map(pos => ({ pos, startStack: caps[pos] ?? 100 }));
  const blinds = { sb: 0.5, bb: 1 };
  const initial = { stacks: Object.fromEntries(seats.map(s => [s.pos, s.startStack - (blinds[s.pos] ?? 0)])) };
  const actions = line.split(',').map(s => {
    const [pos, action, amount = 0] = s.trim().split(' ');
    return { street: 'preflop', pos, action, amount: Number(amount) };
  });
  return { heroPos, net, endedAt, initial, seats, blinds, actions };
}
const walk = 'utg fold,hj fold,co fold,btn fold,sb fold';
const ratio = (hits, opportunities) => ({ hits, opportunities, pct: opportunities ? hits * 100 / opportunities : null });
function row(h) {
  const a = createStatsAccumulator('day', 'UTC');
  a.add(h);
  return a.result().rows[0];
}

test('walk counts for profit, not VPIP/PFR; BB option, SB completion and folds are decisions', () => {
  const a = createStatsAccumulator('day', 'UTC');
  assert.deepEqual(a.result().rows, []);
  a.add(hand('bb', walk, 0.5));
  const saved = a.result();
  assert.deepEqual(saved.rows[0].vpip, ratio(0, 0));
  assert.deepEqual(saved.rows[0].pfr, ratio(0, 0));
  const limped = 'utg call 1,hj fold,co fold,btn fold,sb call 0.5,bb check';
  const option = hand('bb', limped, -9);
  for (const [pos, action, amount] of [['sb', 'check', 0], ['bb', 'bet', 8], ['utg', 'allin', 99],
    ['sb', 'fold', 0], ['bb', 'fold', 0]]) option.actions.push({ street: 'flop', pos, action, amount });
  a.add(option);
  a.add(hand('sb', limped, 2));
  a.add(hand('sb', walk, -0.5));
  assert.deepEqual(a.result(), { period: 'day', timeZone: 'UTC', rows: [{ period: '2026-12-08',
    hands: 4, net: -7, bb100: -175, vpip: ratio(1, 3), pfr: ratio(0, 3), threeBet: ratio(0, 0) }] });
  assert.equal(saved.rows[0].hands, 1);
});

test('squeeze over an open and cold call; neither the opener nor cold caller faces a 3-bet opportunity on return', () => {
  const line = 'utg raise 3,hj fold,co call 3,btn fold,sb allin 10,bb fold,utg raise 22,co fold';
  for (const [hero, hits, opps] of [['utg', 0, 0], ['hj', 0, 1], ['co', 0, 1], ['sb', 1, 1], ['bb', 0, 0]]) {
    const r = row(hand(hero, line, 0, { sb: 10 }));
    assert.deepEqual(r.threeBet, ratio(hits, opps), hero);
    assert.deepEqual(r.pfr, ratio(Number(['utg', 'sb'].includes(hero)), 1), hero);
  }
});

test('limp then back-raise is one 3-bet hit, but isolating limpers is only an open', () => {
  const line = 'utg call 1,hj call 1,co raise 5,btn fold,sb fold,bb fold,utg raise 16,hj fold,co fold';
  assert.deepEqual(row(hand('utg', line)).threeBet, ratio(1, 1));
  assert.deepEqual(row(hand('co', line)).threeBet, ratio(0, 0));
});

test('all-in below, at, short of min raise, and exactly at min raise', () => {
  for (const [stack, pfr, hit] of [[2, 0, 0], [3, 0, 0], [4.5, 1, 0], [5, 1, 1]]) {
    const line = `utg raise 3,hj fold,co fold,btn fold,sb fold,bb allin ${stack}`;
    const r = row(hand('bb', line, -stack, { bb: stack }));
    assert.deepEqual(r.vpip, ratio(1, 1));
    assert.deepEqual(r.pfr, ratio(pfr, 1));
    assert.deepEqual(r.threeBet, ratio(hit, hit));
    assert.equal(r.bb100, -100 * stack);
  }
  const normalized = row(hand('bb', 'utg raise 3,hj fold,co fold,btn fold,sb fold,bb call 2', -3, { bb: 3 }));
  assert.deepEqual(normalized.pfr, ratio(0, 1));
  assert.deepEqual(normalized.threeBet, ratio(0, 0));
});

test('all-in opener requires another live opponent able to contest the re-raise', () => {
  const line = 'utg allin 8,hj fold,co fold,btn fold,sb fold,bb call 7';
  assert.deepEqual(row(hand('bb', line, -8, { utg: 8 })).threeBet, ratio(0, 0));
  assert.deepEqual(row(hand('sb', line, -0.5, { utg: 8 })).threeBet, ratio(0, 1));
});

test('cumulative short all-ins reopen a prior caller only at a full increment; unacted BB can already raise', () => {
  const prefix = 'utg raise 4,hj call 4,co allin 5,btn allin ';
  for (const [size, reopened] of [[6.9, false], [7, true]]) {
    const line = `${prefix}${size},sb fold,bb fold,utg call ${size - 4},hj ${reopened ? 'raise 10' : 'call 2.9'}`;
    const caps = { co: 5, btn: size };
    assert.deepEqual(row(hand('hj', line, 0, caps)).threeBet, ratio(Number(reopened), 1));
    assert.deepEqual(row(hand('bb', line, -1, caps)).threeBet, ratio(0, 1));
  }
});

test('local endedAt drives every period; Sunday, ISO week-year, descending order', () => {
  const dates = ['2021-01-04T07:59:59Z', '2019-12-30T08:00:00Z', '2021-01-04T08:00:00Z', '2021-01-01T07:59:59Z'];
  const expected = {
    day: [['2021-01-04', 1], ['2021-01-03', 1], ['2020-12-31', 1], ['2019-12-30', 1]],
    week: [['2021-W01', 1], ['2020-W53', 2], ['2020-W01', 1]],
    month: [['2021-01', 2], ['2020-12', 1], ['2019-12', 1]],
    year: [['2021', 2], ['2020', 1], ['2019', 1]],
  };
  for (const [period, keys] of Object.entries(expected)) {
    const a = createStatsAccumulator(period, 'America/Los_Angeles');
    for (const d of dates) a.add({ ...hand('bb', walk, 0.5, {}, d), startedAt: '2019-01-01T00:00:00Z' });
    assert.deepEqual(a.result().rows.map(r => [r.period, r.hands]), keys);
  }
});
