import test from 'node:test';
import assert from 'node:assert/strict';
import { createStatsAccumulator, handOpportunities, handScenarios, handStats, metrics, packStats, periodKey } from './battle-stats.mjs';

// Same preflop capture format as the table, omitting cards and other fields
// that the counters must not consult. Amounts on calls are incremental.
const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
function hand(heroPos, line, net = 0, caps = {}, endedAt = '2026-12-08T12:00:00Z') {
  const seats = positions.map(pos => ({ pos, startStack: caps[pos] ?? 100 }));
  const blinds = { sb: 0.5, bb: 1 };
  const initial = { stacks: Object.fromEntries(seats.map(s => [s.pos, s.startStack - (blinds[s.pos] ?? 0)])) };
  return { heroPos, net, endedAt, initial, seats, blinds, actions: actions('preflop', line) };
}
function actions(street, line) {
  return line.split(',').map(s => {
    const [pos, action, amount = 0] = s.trim().split(' ');
    return { street, pos, action, amount: Number(amount) };
  });
}
function finish(h, streets, winners, reason = 'showdown') {
  const cards = ['9d', '2c', 'Kh', 'Ah', '3d'];
  for (const [street, line] of Object.entries(streets)) h.actions.push(...actions(street, line));
  const n = reason === 'showdown' || streets.river ? 5 : streets.turn ? 4 : streets.flop ? 3 : 0;
  return { ...h, board: cards.slice(0, n), reason, winners };
}
const walk = 'utg fold,hj fold,co fold,btn fold,sb fold';
const ratio = (hits, opportunities) => ({ hits, opportunities, pct: opportunities ? hits * 100 / opportunities : null });
function row(h) {
  const counts = handStats(h);
  for (const metric of metrics) {
    const trace = handOpportunities(h, metric);
    assert.deepEqual({ hits: trace.filter(x => x.hit).length, opportunities: trace.length }, counts[metric], metric);
    for (const { step, street, action, hit } of trace) {
      assert.equal(typeof hit, 'boolean');
      if (metric === 'wtsd' || metric === 'wsd') {
        assert.deepEqual([step, street, action], [h.actions.length + 1, 'settlement', 'settlement']);
      } else {
        const a = h.actions[step - 1];
        assert.deepEqual([street, action, h.heroPos], [a.street, a.action, a.pos]);
      }
    }
  }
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
  a.add({ ...option, board: ['2c', '3h', '9s'], winners: ['utg'], reason: '其他人都弃牌' });
  a.add(hand('sb', limped, 2));
  a.add(hand('sb', walk, -0.5));
  assert.deepEqual(a.result(), { period: 'day', timeZone: 'UTC', rows: [{ period: '2026-12-08',
    hands: 4, net: -7, bb100: -175, profitRate: ratio(2, 4), vpip: ratio(1, 3), pfr: ratio(0, 3), threeBet: ratio(0, 0),
    steal: ratio(0, 1), foldToThreeBet: ratio(0, 0), cBet: ratio(0, 0), foldToCBet: ratio(0, 0),
    checkRaise: ratio(0, 0), wtsd: ratio(0, 1), wsd: ratio(0, 0) }] });
  assert.equal(saved.rows[0].hands, 1);
});

test('翻前首次行动前提前弃牌，VPIP/PFR 各记录一次未命中并定位到结算', () => {
  const base = hand('bb', 'utg raise 3,hj fold', -1);
  for (const actions of [[], base.actions]) {
    const h = { ...base, actions, board: [], reason: '提前弃牌，按当前牌力结算' };
    const counts = handStats(h);
    for (const k of metrics) {
      const counted = ['vpip', 'pfr'].includes(k);
      assert.deepEqual(counts[k], { hits: 0, opportunities: Number(counted) });
      assert.deepEqual(handOpportunities(h, k), counted ? [{ step: actions.length + 1, street: 'preflop', action: 'resign', hit: false }] : []);
    }
    assert.deepEqual(handScenarios(h), {});
  }
});

test('已有玩家行动时提前结算不重复统计，也不补记面对加注或摊牌', () => {
  const reason = '提前弃牌，按当前牌力结算';
  const preflop = row(finish(hand('utg', 'utg raise 3,hj raise 9', -3), {}, ['co'], reason));
  assert.equal(preflop.net, -3);
  assert.deepEqual(preflop.pfr, ratio(1, 1));
  assert.deepEqual(preflop.foldToThreeBet, ratio(0, 0));
  const flop = row(finish(hand('utg', 'utg raise 3,bb call 2', -3), { flop:'bb check' }, ['bb'], reason));
  assert.deepEqual(flop.cBet, ratio(0, 0));
  assert.deepEqual(flop.wtsd, ratio(0, 1));
  assert.deepEqual(flop.wsd, ratio(0, 0));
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

test('steal needs a first-in decision; only the opener can fold to a direct full 3-bet', () => {
  const line = 'utg fold,hj fold,co raise 3,btn allin 9,sb fold,bb call 8,co fold';
  const co = row(hand('co', line, -3, { btn: 9 }));
  assert.deepEqual(co.steal, ratio(1, 1));
  assert.deepEqual(co.foldToThreeBet, ratio(1, 1)); // cold call did not change the price
  assert.deepEqual(row(hand('co', line.replace('co fold', 'co call 6'))).foldToThreeBet, ratio(0, 1));
  for (const pos of ['btn', 'bb', 'hj']) {
    const r = row(hand(pos, line, 0, { btn: 9 }));
    assert.deepEqual(r.steal, ratio(0, 0));
    assert.deepEqual(r.foldToThreeBet, ratio(0, 0));
  }
  for (const blocked of [line.replace('bb call 8', 'bb raise 22'),
    line.replace('allin 9', 'allin 4').replace('call 8', 'call 3')]) {
    assert.deepEqual(row(hand('co', blocked)).foldToThreeBet, ratio(0, 0));
  }
  assert.deepEqual(row(hand('btn', 'utg call 1,hj fold,co fold,btn raise 5,sb fold,bb fold,utg fold')).steal, ratio(0, 0));
  assert.deepEqual(row(hand('sb', 'utg fold,hj fold,co fold,btn fold,sb call 0.5,bb check')).steal, ratio(0, 1));
});

test('flop c-bet belongs to the final aggressor; calls preserve direct wagers but raises supersede them', () => {
  const pre = 'utg raise 3,hj fold,co call 3,btn fold,sb fold,bb raise 12,utg call 9,co call 9';
  const play = (pos, streets, winner) => row(finish(hand(pos, pre), streets, [winner], '其他人都弃牌'));
  const bet = { flop: 'bb bet 14,utg call 14,co fold', turn: 'bb allin 74,utg fold' };
  assert.deepEqual(play('bb', bet, 'bb').cBet, ratio(1, 1));
  assert.deepEqual(play('utg', bet, 'bb').cBet, ratio(0, 0));
  assert.deepEqual(play('utg', bet, 'bb').foldToCBet, ratio(0, 1));
  assert.deepEqual(play('co', bet, 'bb').foldToCBet, ratio(1, 1));
  assert.deepEqual(play('co', { flop: 'bb bet 14,utg raise 32,co fold,bb fold' }, 'utg').foldToCBet, ratio(0, 0));
  assert.deepEqual(play('bb', { flop: 'bb check,utg bet 9,co fold,bb fold' }, 'utg').cBet, ratio(0, 1));
  const btnOpen = 'utg fold,hj fold,co fold,btn raise 3,sb fold,bb call 2';
  const donk = finish(hand('btn', btnOpen), { flop: 'bb bet 4,btn fold' }, ['bb'], '其他人都弃牌');
  assert.deepEqual(row(donk).cBet, ratio(0, 0));
  assert.deepEqual(row(donk).foldToCBet, ratio(0, 0));
});

test('check-raise counts responding decisions across streets, not hands, checks or repeated raises', () => {
  const pre = 'utg fold,hj fold,co fold,btn raise 3,sb fold,bb call 2';
  const played = finish(hand('bb', pre), {
    flop: 'bb check,btn bet 3,bb call 3', turn: 'bb check,btn bet 8,bb raise 20,btn raise 36,bb call 16',
    river: 'bb check,btn check',
  }, ['btn']);
  const r = row(played);
  assert.deepEqual(handOpportunities(played, 'checkRaise'), [
    { step: 9, street: 'flop', action: 'call', hit: false },
    { step: 12, street: 'turn', action: 'raise', hit: true },
  ]);
  assert.deepEqual(r.checkRaise, ratio(1, 2));
  assert.deepEqual(r.foldToCBet, ratio(0, 1));
  assert.deepEqual(r.wtsd, ratio(1, 1));
  assert.deepEqual(r.wsd, ratio(0, 1));
  // A checked-to player can shove; the checker facing the last opponent's
  // shove can fold but cannot raise. A covering third player changes that.
  const multi = 'utg fold,hj fold,co fold,btn raise 3,sb call 2.5,bb call 2';
  const shove = 'sb check,bb check,btn allin 7,sb call 7,bb allin 9,sb call 2';
  const h = finish(hand('bb', multi, 0, { btn: 10, bb: 12 }), { flop: shove }, ['bb']);
  assert.deepEqual(row(h).checkRaise, ratio(1, 1)); // legal short raise
  for (const [flop, bbCap, btnCap] of [
    ['sb check,bb check,btn allin 7,sb fold,bb fold', 30, 10], // no funded opponent
    ['sb check,bb check,btn bet 12,sb call 12,bb call 7', 10, 100], // only chips to call
    ['sb check,bb check,btn allin 0.5,sb call 0.5,bb call 0.5', 30, 3.5], // not reopened
  ]) {
    assert.deepEqual(row(finish(hand('bb', multi, 0, { btn: btnCap, bb: bbCap }), { flop }, ['btn'])).checkRaise, ratio(0, 0));
  }
});

test('runouts count for live all-ins, never for preflop spectators; splits count as wins, refunds do not', () => {
  const pre = 'utg fold,hj fold,co fold,btn allin 100,sb fold,bb call 49';
  const split = finish(hand('bb', pre, 0, { bb: 50 }), {}, ['btn', 'bb']);
  const r = row(split);
  for (const key of ['wtsd', 'wsd']) assert.deepEqual(r[key], ratio(1, 1));
  for (const key of ['cBet', 'foldToCBet', 'checkRaise']) assert.deepEqual(r[key], ratio(0, 0));
  const refunded = row({ ...split, heroPos: 'btn', winners: ['bb'], payouts: { bb: 100.5, btn: 50 }, net: -50 });
  assert.deepEqual(refunded.cBet, ratio(0, 0));
  assert.deepEqual(refunded.wsd, ratio(0, 1));
  assert.deepEqual(row({ ...split, heroPos: 'sb' }).wtsd, ratio(0, 0));
  const flopFold = finish(hand('sb', 'utg fold,hj fold,co fold,btn raise 3,sb call 2.5,bb call 2'),
    { flop: 'sb check,bb check,btn allin 97,sb fold,bb call 97' }, ['bb']);
  assert.deepEqual(row(flopFold).wtsd, ratio(0, 1));
  assert.deepEqual(row(flopFold).wsd, ratio(0, 0));
  const sidePot = finish(hand('sb', 'utg allin 20,hj fold,co fold,btn fold,sb allin 25,bb call 24',
    -15, { utg: 20, sb: 25, bb: 25 }), {}, ['utg', 'sb']);
  const sideWinner = row({ ...sidePot, payouts: { utg: 60, sb: 10 } });
  assert.deepEqual(sideWinner.wsd, ratio(1, 1));
  assert.deepEqual(sideWinner.profitRate, ratio(0, 1));
});

test('BB drill requires a first-in BTN open and an SB fold, not a legal 3-bet', () => {
  const open = 'utg fold,hj fold,co fold,btn raise 3,sb fold,bb call 2';
  for (const [line, caps] of [[open, {}], [open.replace('bb call 2', 'bb fold'), { bb: 3 }],
    [open.replace('btn raise 3', 'btn allin 3'), { btn: 3 }]]) {
    assert.deepEqual(handScenarios(hand('bb', line, 0, caps)), { bbVsBtn: 6 });
  }
  for (const line of [open.replace('utg fold', 'utg call 1'), open.replace('co fold', 'co raise 2'),
    open.replace('sb fold', 'sb call 2.5'), open.replace('sb fold', 'sb raise 9'), open.replace(',sb fold', ''),
    open.replace('btn raise 3', 'btn call 1'), open.replace(',bb call 2', '')]) {
    assert.deepEqual(handScenarios(hand('bb', line)), {}, line);
  }
  assert.deepEqual(handScenarios(hand('sb', open)), {});
});

test('drills use the first actual metric opportunity, whether taken or declined', () => {
  const pre = 'utg fold,hj fold,co fold,btn raise 3,sb fold,bb raise 9,btn call 6';
  for (const response of ['call 6', 'fold', 'raise 20']) {
    assert.deepEqual(handScenarios(hand('btn', pre.replace('btn call 6', `btn ${response}`))), { facingThreeBet: 7 });
  }
  for (const flop of ['bb bet 5,btn raise 12,bb fold', 'bb check,btn bet 12,bb fold']) {
    const h = finish(hand('bb', pre), { flop }, ['btn'], '其他人都弃牌');
    assert.deepEqual(handScenarios(h), { bbVsBtn: 6, flopCBet: 8 });
    assert.deepEqual(handScenarios({ ...h, heroPos: 'btn' }), { facingThreeBet: 7 });
  }
  const noResponse = hand('btn', pre.replace(',btn call 6', ''));
  assert.deepEqual(handScenarios(noResponse), {});
  assert.deepEqual(handScenarios({ ...noResponse, actions: [] }), {});
});

test('one preflop opportunity points to its first decision or the later converting hit', () => {
  const line = 'utg raise 4,hj call 4,co allin 5,btn allin 7,sb fold,bb fold,utg call 3,hj raise 10,utg raise 16,hj raise 24';
  const h = hand('hj', line, 0, { co: 5, btn: 7 });
  const firstCall = [{ step: 2, street: 'preflop', action: 'call', hit: true }];
  const backRaise = [{ step: 8, street: 'preflop', action: 'raise', hit: true }];
  assert.deepEqual(handOpportunities(h, 'vpip'), firstCall);
  assert.deepEqual(handOpportunities(h, 'pfr'), backRaise);
  assert.deepEqual(handOpportunities(h, 'threeBet'), backRaise);
  const missed = { ...h, actions: [...h.actions.slice(0, 7), ...actions('preflop', 'hj call 3')] };
  assert.deepEqual(handOpportunities(missed, 'threeBet'), [{ ...firstCall[0], hit: false }]);
  assert.deepEqual(handOpportunities(hand('bb', walk), 'vpip'), []);
});

test('storage exports match packed v3 order and accept a reusable local date formatter', () => {
  assert.deepEqual(metrics, ['vpip', 'pfr', 'threeBet', 'foldToThreeBet', 'cBet', 'foldToCBet', 'steal', 'checkRaise', 'wtsd', 'wsd']);
  assert.equal(packStats(handStats(hand('sb', walk))), '3:' + ['01', '01', '00', '00', '00', '00', '01', '00', '00', '00'].join(''));
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  assert.equal(periodKey('week', formatter, new Date('2021-01-04T07:59:59Z')), '2020-W53');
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
