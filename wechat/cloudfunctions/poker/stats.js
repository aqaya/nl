// Generated from battle-stats.mjs; parity checked by battle-wechat-history.test.mjs.
// Order is shared by the v2 and v3 database formats: two decimal digits per metric
// (hits, opportunities). Each is at most one per hand, except checkRaise (3).
const metrics = Object.freeze(['vpip', 'pfr', 'threeBet', 'foldToThreeBet', 'cBet', 'foldToCBet', 'steal', 'checkRaise', 'wtsd', 'wsd']);
const counters = () => Object.fromEntries(metrics.map(key => [key, { hits: 0, opportunities: 0 }]));
function packStats(counts) {
  return '3:' + metrics.map(key => {
    const { hits, opportunities } = counts[key];
    if (hits > opportunities || opportunities > (key === 'checkRaise' ? 3 : 1)) throw Error(`Invalid hand count: ${key}`);
    return `${hits}${opportunities}`;
  }).join('');
}
function unpackStats(text) {
  if (!/^[23]:[0-3]{20}$/.test(text)) throw Error('Invalid packed battle stats');
  return Object.fromEntries(metrics.map((key, i) => [key, { hits: Number(text[2 + 2 * i]), opportunities: Number(text[3 + 2 * i]) }]));
}

// Calls are incremental; bets/raises/allins are street totals. cap is the
// most this seat can put in on this street (chips behind plus current put).
function analyzeHand({ heroPos, blinds, initial, seats, actions, board, reason, winners }, metric, trace, scenarios) {
  const counts = counters();
  let step = 0;
  function observe(key, hit, location) {
    const count = counts[key];
    const fresh = !count.opportunities || key === 'checkRaise';
    // Keep the first decision unless a later action converts the same
    // opportunity to a hit (e.g. limp/back-raise). Don't move a hit again.
    if (!fresh && (!hit || count.hits)) return;
    if (fresh) {
      count.opportunities++;
      if (scenarios && key === 'foldToThreeBet') scenarios.facingThreeBet = step;
      if (scenarios && key === 'cBet') scenarios.flopCBet = step;
    }
    if (hit) count.hits++;
    if (key === metric) {
      const { street, action } = location ?? actions[step - 1] ?? { street: 'settlement', action: 'settlement' };
      trace[count.opportunities - 1] = { step, street, action, hit };
    }
  }
  const players = new Map(seats.map(({ pos, startStack }) => {
    const put = pos === 'sb' || pos === 'bb' ? blinds[pos] : 0;
    return [pos, { put, cap: initial?.stacks?.[pos] != null ? put + initial.stacks[pos] : startStack,
      acted: false, folded: false }];
  }));
  const eps = 1e-8;
  let street = 'preflop', price = blinds.bb, increment = blinds.bb;
  let raises = 0, opener, preAggressor, facingThree = false, unopened = true, foldedPre = false;
  let btnOpenStep;
  let checked = false, facingCBet = false;
  for (const a of actions) {
    step++;
    if (street !== a.street) {
      for (const p of players.values()) { p.cap -= p.put; p.put = 0; p.acted = false; }
      street = a.street; price = 0; increment = blinds.bb;
      checked = facingCBet = false;
    }
    const { pos, action, amount } = a;
    const p = players.get(pos), hero = pos === heroPos;
    const total = action === 'call' ? p.put + amount :
      ['raise', 'bet', 'allin'].includes(action) ? amount : p.put;
    const increase = total - price, raised = increase > eps;
    const fullRaise = raised && increase + eps >= increment;
    const contestable = () => [...players.values()].some(q => q !== p && !q.folded && q.cap > price + eps);
    if (street === 'preflop') {
      if (unopened && pos === 'btn' && raised) btnOpenStep = step;
      if (hero) {
        // A call-or-fold decision still qualifies against a BTN shove or with a short BB.
        if (scenarios && pos === 'bb' && btnOpenStep === step - 2 &&
            actions[step - 2].pos === 'sb' && actions[step - 2].action === 'fold') scenarios.bbVsBtn = step;
        observe('vpip', total > p.put + eps);
        observe('pfr', raised);
        if (raises === 1 && opener !== pos && p.cap + eps >= price + increment &&
            (!p.acted || price - p.put + eps >= increment) && contestable()) {
          observe('threeBet', fullRaise);
        }
        if (unopened && ['co', 'btn', 'sb'].includes(pos) && p.cap > price + eps && contestable()) observe('steal', raised);
        if (facingThree && opener === pos && p.put < price - eps) observe('foldToThreeBet', action === 'fold');
        foldedPre = action === 'fold';
      }
      if (raised) {
        preAggressor = pos;
        facingThree = fullRaise && raises === 1;
        if (fullRaise) {
          raises++;
          if (raises === 1) opener = pos;
        }
      }
      if (action !== 'fold') unopened = false;
    } else {
      // Only an unopened flop can be c-bet. Calls/folds in between leave the
      // bet direct; any price increase makes subsequent actors face a raise.
      const cBetTurn = street === 'flop' && price === 0 && pos === preAggressor && contestable();
      if (hero) {
        if (cBetTurn) observe('cBet', raised);
        if (facingCBet && p.put < price - eps) observe('foldToCBet', action === 'fold');
        if (checked && price > eps && p.cap > price + eps && price - p.put + eps >= increment && contestable()) {
          observe('checkRaise', raised); // A legal short all-in raise also counts.
        }
        checked = action === 'check'; // Only the first response after that check.
      }
      if (raised) facingCBet = cBetTurn;
    }
    if (fullRaise) increment = increase;
    price = Math.max(price, total);
    p.put = total; p.acted = true; p.folded = action === 'fold';
  }
  step = actions.length + 1;
  if (reason === '提前弃牌，按当前牌力结算' && street === 'preflop' && board?.length === 0 && !counts.vpip.opportunities) {
    const location = { street: 'preflop', action: 'resign' };
    observe('vpip', false, location);
    observe('pfr', false, location);
  }
  // An all-in runout can deal a complete board without a single flop action.
  if (!foldedPre && board?.length >= 3) {
    const showdown = reason === 'showdown' && !players.get(heroPos).folded;
    observe('wtsd', showdown);
    if (showdown) observe('wsd', winners.includes(heroPos)); // Includes splits/side pots, not uncalled refunds.
  }
  return counts;
}

function handStats(hand) {
  return analyzeHand(hand);
}

function handScenarios(hand) {
  const scenarios = {};
  analyzeHand(hand, undefined, undefined, scenarios);
  return scenarios;
}

function handOpportunities(hand, metric) {
  const trace = [];
  analyzeHand(hand, metric, trace);
  return trace;
}

function periodKey(period, formatter, instant) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(p => [p.type, p.value]));
  const { year, month, day } = parts;
  if (period === 'year') return year;
  if (period === 'month') return `${year}-${month}`;
  const localDate = `${year}-${month}-${day}`;
  if (period === 'day') return localDate;
  // ISO week-year is the year of the local week's Thursday. Do the civil
  // date arithmetic on a UTC calendar so DST never changes the day length.
  const thu = new Date(`${localDate}T00:00:00Z`);
  thu.setUTCDate(thu.getUTCDate() + 4 - (thu.getUTCDay() || 7));
  const y = thu.getUTCFullYear();
  const w = 1 + Math.floor((thu - Date.UTC(y, 0, 1)) / (7 * 86400000));
  return `${y}-W${String(w).padStart(2, '0')}`;
}

const rate = (hits, opportunities) => ({ hits, opportunities, pct: opportunities ? 100 * hits / opportunities : null });

// Retain O(distinct periods) counters, no hands, IDs or action lists.
// Each add uses O(seats) temporary space. result() returns a detached snapshot.
function createStatsAccumulator(period, timeZone) {
  if (!['day', 'week', 'month', 'year'].includes(period)) throw new RangeError('Unsupported stats period');
  if (!timeZone) throw new RangeError('Expected an IANA time zone');
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const buckets = new Map();
  function addCounts(endedAt, net, counts) {
    if (!Number.isFinite(net)) throw new TypeError('Expected settled net in BB');
    const key = periodKey(period, formatter, new Date(endedAt));
    const b = buckets.get(key) ?? { hands: 0, net: 0, profitable: 0, counts: counters() };
    b.hands++;
    if (net > 0) b.profitable++;
    b.net += net;
    for (const k of metrics) {
      b.counts[k].hits += counts[k].hits;
      b.counts[k].opportunities += counts[k].opportunities;
    }
    buckets.set(key, b);
  }
  return {
    add(hand) { addCounts(hand.endedAt, hand.net, handStats(hand)); },
    addCounts,
    result() {
      return { period, timeZone, rows: [...buckets.keys()].sort().reverse().map(key => {
        const b = buckets.get(key);
        return { period: key, hands: b.hands, net: b.net, bb100: 100 * b.net / b.hands,
          profitRate: rate(b.profitable, b.hands),
          ...Object.fromEntries(metrics.map(k => [k, rate(b.counts[k].hits, b.counts[k].opportunities)])) };
      }) };
    },
  };
}

module.exports = { metrics, packStats, unpackStats, handStats, handScenarios, handOpportunities, periodKey, createStatsAccumulator };
