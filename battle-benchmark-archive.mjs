import { validMiniOptions } from './battle-benchmark-minimax.mjs';

// Only gameplay data is accepted. In particular, seat configs may not contain
// endpoints, headers or credentials, and actions never carry raw model output.
const shape = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const uint = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const pos = p => ['sb','bb','utg','hj','co','btn'].includes(p);
const chips = n => Number.isFinite(n) && n >= 0;
const players = xs => Array.isArray(xs) && xs.length >= 2 && xs.length <= 6;
const cards = (xs, max) => Array.isArray(xs) && xs.length <= max && xs.every(c => typeof c === 'string' && /^[2-9TJQKA][shdc]$/.test(c));
const label = s => typeof s === 'string' && s.trim().length > 0;
const provider = p => ['minimax','bailian','chatgpt','openai'].includes(p);
function validFrame(frame, seats) {
  return chips(frame?.pot) && shape(frame.stacks,seats.map(s => s.pos)) && seats.every(s => chips(frame.stacks[s.pos]) && frame.stacks[s.pos] <= s.startStack) &&
    Math.round(frame.pot*10) === seats.reduce((sum,s) => sum+Math.round(s.startStack*10)-Math.round(frame.stacks[s.pos]*10),0);
}
function validAction(a, seats, withStacks) {
  if (!a || typeof a !== 'object') return false;
  const keys = ['street','pos','action','amount','requestedAmount'];
  if (withStacks) {
    if (!validFrame(a,seats) || !seats.some(s => s.pos === a.pos)) return false;
    keys.push('pot','stacks');
  }
  if (Object.hasOwn(a,'decisionBy')) {
    const by = a.decisionBy;
    if (!shape(by,['participant','name','provider','model','request','retries']) || !uint(by.participant,seats.length-1) ||
        !seats.some(s => s.pos === a.pos && s.participant === by.participant) || !label(by.name) || !provider(by.provider) || !label(by.model) ||
        !uint(by.request,0xffffffff) || by.request < 1 || !uint(by.retries,3)) return false;
    keys.push('decisionBy');
  }
  if (Object.hasOwn(a,'rationale')) {
    if (typeof a.rationale !== 'string' || a.rationale.length > 1000) return false;
    keys.push('rationale');
  }
  return shape(a,keys) && ['preflop','flop','turn','river'].includes(a.street) && pos(a.pos) &&
    ['fold','check','call','bet','raise','allin'].includes(a.action) && chips(a.amount) && chips(a.requestedAmount);
}
function hand(h) {
  const withStacks = h != null && Object.hasOwn(h,'initial');
  const fields = ['block','rotation','board','seats','actions'], seatFields = ['participant','pos','holeCards','contributed','net'];
  if (withStacks) { fields.push('initial'); seatFields.push('startStack','endStack'); }
  return shape(h, fields) && uint(h.block,1000) && h.block > 0 && uint(h.rotation,6) && h.rotation > 0 && cards(h.board,5) &&
    players(h.seats) && h.seats.every(s => shape(s,seatFields) && uint(s.participant,h.seats.length-1) &&
      (!withStacks || (chips(s.startStack) && (s.net === null ? s.endStack === null : chips(s.endStack) && Math.round((s.endStack-s.startStack)*10) === Math.round(s.net*10)))) &&
      pos(s.pos) && cards(s.holeCards,2) && s.holeCards.length === 2 && chips(s.contributed) && (s.net === null || Number.isFinite(s.net))) &&
    (!withStacks || (shape(h.initial,['stacks','pot']) && validFrame(h.initial,h.seats))) &&
    Array.isArray(h.actions) && h.actions.every(a => validAction(a,h.seats,withStacks));
}
function score(s) {
  return shape(s,['participant','hands','net','profitable','bb100','positions','liveHands','liveNet']) && uint(s.participant,5) &&
    uint(s.hands,6000) && uint(s.liveHands,6000) && uint(s.profitable,s.hands) && [s.net,s.liveNet,s.bb100].every(Number.isFinite) &&
    s.positions && typeof s.positions === 'object' && !Array.isArray(s.positions) && Object.entries(s.positions).every(([p,v]) => pos(p) && Number.isFinite(v));
}
function summaryShape(d) {
  const fields = ['status','blocks','requests','scores','current'];
  if (!uint(d?.blocks,1000)) return false;
  if (!Object.hasOwn(d,'discarded')) return shape(d,fields);
  if (!shape(d,[...fields,'discarded']) || !Array.isArray(d.discarded) || !d.discarded.length ||
      d.blocks + d.discarded.length > 1000) return false;
  let previous = 0;
  for (const block of d.discarded) {
    if (!uint(block,1000) || block <= previous) return false;
    previous = block;
  }
  return true;
}
export function validBenchmarkRecord(record) {
  if (!shape(record,['runId','kind','seq','at','detail']) || typeof record.runId !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(record.runId) || !uint(record.seq,0xffffffff) ||
      typeof record.at !== 'string' || record.at.length !== 24 || !Number.isFinite(Date.parse(record.at))) return false;
  const d = record.detail;
  if (record.kind === 'start') return record.seq === 0 && shape(d,['count','players']) && uint(d.count,1000) && d.count > 0 && players(d.players) &&
    d.players.every(p => (shape(p,['name','provider','model']) || (shape(p,['name','provider','model','options']) && p.provider === 'minimax' && validMiniOptions(p.model,p.options))) &&
      label(p.name) && label(p.model) && provider(p.provider));
  if (record.kind === 'hand') return hand(d) && d.rotation <= d.seats.length && record.seq === (d.block-1)*d.seats.length+d.rotation && d.seats.every(s => Number.isFinite(s.net));
  return ['pause','finish'].includes(record.kind) && summaryShape(d) &&
    (record.kind === 'pause' ? d.status === 'paused' && record.seq === d.requests : ['completed','stopped'].includes(d.status) && record.seq === 0) &&
    uint(d.requests,0xffffffff) && players(d.scores) && d.scores.every(score) &&
    (d.current === null || hand(d.current) || (players(d.current) && d.current.length <= d.scores.length && d.current.every(hand)));
}

export const benchmarkDDL = `CREATE TABLE IF NOT EXISTS battle_benchmark_records (
  run_id CHAR(36) CHARACTER SET ascii NOT NULL, kind VARCHAR(8) CHARACTER SET ascii NOT NULL,
  seq INT UNSIGNED NOT NULL, recorded_at CHAR(24) CHARACTER SET ascii NOT NULL, detail JSON NOT NULL,
  PRIMARY KEY (run_id, kind, seq), INDEX benchmark_time (kind, recorded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
