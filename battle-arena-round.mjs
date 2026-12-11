// One immutable balance sheet per round event. Index 0 is the human; 1–5 are
// clockwise neighbours, independent of the button. Amounts are decimal BB.
export const roundDDL = `CREATE TABLE IF NOT EXISTS battle_arena_round_events (
  round_id CHAR(36) CHARACTER SET ascii NOT NULL, seq INT UNSIGNED NOT NULL,
  recorded_at CHAR(24) CHARACTER SET ascii NOT NULL, detail JSON NOT NULL,
  PRIMARY KEY (round_id, seq), INDEX round_time (recorded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
const id = s => typeof s === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(s);
const keys = (o, names) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === names.length && names.every(k => Object.hasOwn(o,k));
const chips = n => Number.isFinite(n) && n >= 0 && n <= 1e12 && Number.isInteger(n * 10);
const six = xs => Array.isArray(xs) && xs.length === 6 && xs.every(chips);
const total = xs => xs.reduce((a,b) => a + Math.round(b*10),0);
export function validRoundRecord(r) {
  if (!keys(r,['roundId','seq','at','initial','hands','stacks','added','heroPos','event']) || !id(r.roundId) ||
      !Number.isInteger(r.seq) || r.seq < 0 || r.seq > 0xffffffff || !Number.isInteger(r.hands) || r.hands < 0 || r.hands > r.seq ||
      typeof r.at !== 'string' || r.at.length !== 24 || !Number.isFinite(Date.parse(r.at)) ||
      ![25,50,100,200].includes(r.initial) || !six(r.stacks) || !six(r.added) || total(r.stacks) !== r.initial*60 + total(r.added) ||
      !(r.heroPos === null || ['utg','hj','co','btn','sb','bb'].includes(r.heroPos))) return false;
  const e = r.event;
  if (r.seq === 0) return keys(e,['kind']) && e.kind === 'start' && r.hands === 0 && r.heroPos === null && r.stacks.every(n => n === r.initial) && total(r.added) === 0;
  if (e?.kind === 'hand') return keys(e,['kind','handId']) && id(e.handId) && r.heroPos !== null && r.hands > 0;
  if (e?.kind === 'topup') return keys(e,['kind','player','amount']) && Number.isInteger(e.player) && e.player >= 0 && e.player < 6 && chips(e.amount) && e.amount > 0 && e.amount <= 100000 && r.added[e.player] >= e.amount;
  return keys(e,['kind']) && e.kind === 'finish';
}
