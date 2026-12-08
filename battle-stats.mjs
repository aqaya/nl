// Input: one completed battle capture per add(), exactly once. Capture money
// (including hero's settled, signed net) is already in BB. Calls are amounts
// paid; bets, raises and allins are street totals. Only replay preflop.
// VPIP/PFR: per hand with a hero preflop decision (exclude a BB walk).
// VPIP requires voluntary chips beyond forced blinds; PFR requires raising
// the price, including a short all-in raise, but never an all-in call.
// 3-bet: full re-raise of someone else's single full opening raise. Incomplete
// shoves change the price, not the full-raise count or minimum increment.
// Count at most one opportunity/hit per hand, not one per decision.
export function preflopStats(hand) {
  const { heroPos, blinds, initial, seats, actions } = hand;
  const players = new Map(seats.map(({ pos, startStack }) => {
    const put = pos === 'sb' || pos === 'bb' ? blinds[pos] : 0;
    return [pos, { put, cap: initial?.stacks?.[pos] != null ? put + initial.stacks[pos] : startStack,
      acted: false, folded: false }];
  }));
  const eps = 1e-8; // BB; ignore floating-point noise at a minimum raise boundary
  let price = blinds.bb, increment = blinds.bb, raises = 0, opener;
  let decision = false, vpip = false, pfr = false, threeOpp = false, threeHit = false;
  for (const { street, pos, action, amount } of actions) {
    if (street !== 'preflop') break;
    const p = players.get(pos);
    const total = action === 'call' ? p.put + amount :
      ['raise', 'bet', 'allin'].includes(action) ? amount : p.put;
    const increase = total - price;
    const fullRaise = increase + eps >= increment && increase > eps;
    if (pos === heroPos) {
      decision = true;
      if (total > p.put + eps) vpip = true;
      if (increase > eps) pfr = true;
      // Never infer opportunity from the eventual outcome. A live player
      // behind can still contest a squeeze even if the opener is all-in.
      if (raises === 1 && opener !== pos && p.cap + eps >= price + increment &&
          (!p.acted || price - p.put + eps >= increment) &&
          [...players.values()].some(q => q !== p && !q.folded && q.cap > price + eps)) {
        threeOpp = true;
        if (fullRaise) threeHit = true;
      }
    }
    if (fullRaise) {
      if (++raises === 1) opener = pos;
      increment = increase;
    }
    price = Math.max(price, total);
    p.put = total;
    p.acted = true;
    p.folded = action === 'fold';
  }
  return { decision, vpip, pfr, threeOpp, threeHit };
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
export function createStatsAccumulator(period, timeZone) {
  if (!['day', 'week', 'month', 'year'].includes(period)) throw new RangeError('Unsupported stats period');
  if (!timeZone) throw new RangeError('Expected an IANA time zone');
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const buckets = new Map();
  function addFlags(endedAt, net, flags) {
    if (!Number.isFinite(net)) throw new TypeError('Expected settled net in BB');
    const key = periodKey(period, formatter, new Date(endedAt));
    const b = buckets.get(key) ?? { hands: 0, net: 0, decisions: 0, vpip: 0, pfr: 0, threeHit: 0, threeOpp: 0 };
    b.hands++;
    b.net += net;
    b.decisions += flags.decision;
    b.vpip += flags.vpip;
    b.pfr += flags.pfr;
    b.threeHit += flags.threeHit;
    b.threeOpp += flags.threeOpp;
    buckets.set(key, b);
  }
  return {
    add(hand) { addFlags(hand.endedAt, hand.net, preflopStats(hand)); },
    addFlags,
    result() {
      return { period, timeZone, rows: [...buckets.keys()].sort().reverse().map(key => {
        const b = buckets.get(key);
        return { period: key, hands: b.hands, net: b.net, bb100: 100 * b.net / b.hands,
          vpip: rate(b.vpip, b.decisions), pfr: rate(b.pfr, b.decisions), threeBet: rate(b.threeHit, b.threeOpp) };
      }) };
    },
  };
}
