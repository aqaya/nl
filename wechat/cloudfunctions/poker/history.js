'use strict';
// Server-only. db is wx-server-sdk's cloud.database(); owner is getWXContext().OPENID.
const { createHash } = require('node:crypto');
const { userId } = require('./account');
const { createStatsAccumulator, handStats, handOpportunities, handScenarios, metrics, packStats, periodKey, unpackStats } = require('./stats');
const { positions, boardSize, id, seq, page, exact, decisionRef, ownerId, snapshotBytes, statsFormat, opportunityWindow } = require('./history-validation');

const HANDS = 'poker_hands', CHUNKS = 'poker_chunks', FEEDBACK = 'poker_feedback', BOOK = 'poker_notebook';
const PAGE = 20, CHUNK = 18 * 1024; // 24 KiB base64 plus small, fixed-size metadata.
class HistoryError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const invalid = () => { throw new HistoryError(400, '历史牌局请求格式无效'); };
const missingHand = () => { throw new HistoryError(404, '没有这手已结算的牌局'); };
const missingDecision = () => { throw new HistoryError(404, '没有这条玩家决策记录'); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const key = (...tuple) => digest(JSON.stringify(tuple)).slice(0, 32);
const order = (endedAt, handId) => endedAt + handId.toLowerCase();
const handDoc = (owner, handId) => key(owner, handId.toLowerCase());
const noteDoc = (owner, handId, seq) => key(owner, handId.toLowerCase(), seq);
const feedbackDoc = (owner, requestId) => key(owner, requestId.toLowerCase());
const chunkDoc = (owner, handId, hash, i) => key(owner, handId.toLowerCase(), hash, i);
const fields = keys => Object.fromEntries(keys.map(k => [k, true]));
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k]]));
const summaryKeys = ['handId', 'startedAt', 'endedAt', 'heroPos', 'net', 'pot', 'winners', 'heroCards'];
const feedbackKeys = ['handId', 'seq', 'requestId', 'kind', 'status', 'comment', 'rationale'];
const noteKeys = ['handId', 'seq', 'endedAt', 'heroPos', 'street'];

// Even point lookups check the owner; neither query operators nor document IDs
// come from an unvalidated event. No client-facing CloudBase database permissions needed.
function query(db, name, owner, filter = {}) {
  return db.collection(name).where({ ...filter, owner });
}
async function one(db, name, owner, filter) {
  return (await query(db, name, owner, filter).limit(1).get()).data[0];
}
async function insertOnce(db, name, row, identity) {
  try { await db.collection(name).add({ data: row }); }
  catch (error) {
    // A retry/ambiguous acknowledgement is success only if the immutable
    // logical key already exists. Don't assume a particular SDK error string.
    if (!await one(db, name, row.owner, { _id: row._id, ...identity })) throw error;
  }
}
async function saveHand(db, owner, h) {
  const bytes = snapshotBytes(h);
  if (!bytes) return invalid();
  const handKey = h.handId.toLowerCase(), _id = handDoc(owner, handKey);
  if (await one(db, HANDS, owner, { _id, handKey })) return { saved: true };
  let stats, trace, scenarios;
  try {
    const counts = handStats(h);
    stats = packStats(counts);
    scenarios = handScenarios(h);
    trace = Object.fromEntries(metrics.filter(m => counts[m].opportunities).map(m => [m, handOpportunities(h, m)]));
  } catch { return invalid(); }
  // Stage content-addressed chunks first. Only the final insert publishes a
  // hand. Crashes/retries and concurrent, conflicting snapshots cannot mix bytes.
  const hash = digest(bytes), parts = Math.ceil(bytes.length / CHUNK);
  for (let base = 0; base < parts; base += 8) {
    const jobs = [];
    for (let i = base; i < Math.min(base + 8, parts); i++) {
      const identity = { handKey, hash, i };
      jobs.push(insertOnce(db, CHUNKS, { _id: chunkDoc(owner, handKey, hash, i), owner, ...identity,
        bytes: bytes.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64') }, identity));
    }
    await Promise.all(jobs);
  }
  const heroCards = h.seats.find(seat => seat.pos === h.heroPos).holeCards;
  await insertOnce(db, HANDS, { ...pick({ ...h, heroCards }, summaryKeys), _id, owner, userId:userId(owner), handKey, hash, parts,
    orderKey: order(h.endedAt, handKey), stats, trace, scenarios }, { handKey });
  return { saved: true };
}
async function readHand(db, owner, row) {
  const buffers = [];
  for (let base = 0; base < row.parts; base += 10) {
    const ids = Array.from({ length: Math.min(10, row.parts - base) }, (_, n) => chunkDoc(owner, row.handKey, row.hash, base + n));
    const { data } = await query(db, CHUNKS, owner, { _id: db.command.in(ids) }).limit(ids.length).get();
    const byId = new Map(data.map(c => [c._id, c]));
    ids.forEach((id, n) => {
      const c = byId.get(id);
      if (c?.handKey !== row.handKey || c.hash !== row.hash || c.i !== base + n) throw Error('Missing replay chunk');
      buffers.push(Buffer.from(c.bytes, 'base64'));
    });
  }
  const bytes = Buffer.concat(buffers);
  if (digest(bytes) !== row.hash) throw Error('Incomplete replay');
  return JSON.parse(bytes.toString('utf8'));
}
async function saveFeedback(db, owner, row) {
  if (!ownerId(owner) || !row) throw new TypeError('Invalid feedback');
  const { handId, seq: n, requestId, kind, status, rationale = '', comment = '' } = row;
  if (!id(handId) || !id(requestId) || !seq(n) || !['coach', 'decision'].includes(kind) ||
      typeof status !== 'string' || !/^[\w-]{1,32}$/.test(status) ||
      [rationale, comment].some(s => typeof s !== 'string' || Buffer.byteLength(s) > 8192)) throw new TypeError('Invalid feedback');
  const requestKey = requestId.toLowerCase();
  await insertOnce(db, FEEDBACK, { _id: feedbackDoc(owner, requestKey), owner, requestKey, handId, seq: n, requestId, kind, status, rationale, comment,
    orderKey: String(n).padStart(4, '0') + requestKey }, { requestKey });
}
const accepted = (h, f) => {
  const step = h.actions[f.seq - 1];
  return f.handId === h.handId && step?.seq === f.seq && step.requestId === f.requestId && f.kind === (step.pos === h.heroPos ? 'coach' : 'decision');
};
async function get(db, owner, row) {
  const hand = await readHand(db, owner, row), feedback = [];
  let last;
  for (;;) {
    const filter = { handId: hand.handId };
    if (last) filter.orderKey = db.command.gt(last);
    const { data } = await query(db, FEEDBACK, owner, filter).orderBy('orderKey', 'asc').limit(PAGE).get();
    for (const f of data) if (accepted(hand, f)) feedback.push(pick(f, feedbackKeys));
    if (data.length < PAGE) return { hand, feedback };
    last = data[data.length - 1].orderKey;
  }
}
async function getStats(db, owner, period, timeZone) {
  // New immutable hands can land behind a keyset cursor. Since hands are
  // insert-only, matching an owner-scoped count proves no row was missed.
  for (let attempt = 0; attempt < 3; attempt++) {
    const accum = createStatsAccumulator(period, timeZone);
    let last, seen = 0;
    for (;;) {
      const { data } = await query(db, HANDS, owner, last ? { handKey: db.command.gt(last) } : {})
        .orderBy('handKey', 'asc').field(fields(['handKey', 'endedAt', 'net', 'stats'])).limit(64).get();
      for (const row of data) accum.addCounts(row.endedAt, row.net, unpackStats(row.stats));
      seen += data.length;
      if (data.length < 64) break;
      last = data[data.length - 1].handKey;
    }
    if (seen === (await query(db, HANDS, owner).count()).total) return accum.result();
  }
  throw Error('History changed during scan');
}
async function opportunities(db, owner, input, window) {
  const { metric, period, from, to, cursor } = input;
  let upper = window.upper;
  if (cursor) {
    const before = order(cursor.endedAt, cursor.handId);
    if (!upper || before < upper) upper = before;
  }
  if (window.lower && upper && window.lower >= upper) return { rows: [], nextCursor: null };
  const lowerBound = window.lower && db.command.gte(window.lower), upperBound = upper && db.command.lt(upper);
  const bound = lowerBound && upperBound ? lowerBound.and(upperBound) : lowerBound || upperBound;
  const { data } = await query(db, HANDS, owner, bound ? { orderKey: bound } : {}).orderBy('orderKey', 'desc')
    .field(fields(['handId', 'endedAt', 'heroPos', 'trace'])).limit(PAGE + 1).get();
  const nextCursor = data.length > PAGE ? pick(data[PAGE - 1], ['endedAt', 'handId']) : null, rows = [];
  for (const h of data.slice(0, PAGE)) {
    if (from !== null) {
      const key = periodKey(period, window.format, new Date(h.endedAt));
      if (key < from || key > to) continue;
    }
    for (const item of h.trace[metric] || []) rows.push({ ...pick(h, ['handId', 'endedAt', 'heroPos']), ...item });
  }
  return { rows, nextCursor };
}
async function decision(db, owner, route, ref, row) {
  const _id = noteDoc(owner, ref.handId, ref.seq), identity = { handId: row.handId, seq: ref.seq };
  if (['notebook-prompt', 'notebook-reveal'].includes(route) && !await one(db, BOOK, owner, { _id, ...identity })) return missingDecision();
  const hand = await readHand(db, owner, row), a = hand.actions[ref.seq - 1];
  if (a?.seq !== ref.seq || a.pos !== hand.heroPos) return missingDecision();
  const { heroPos, endedAt } = hand, { street } = a;
  if (route === 'notebook-add') {
    await insertOnce(db, BOOK, { _id, owner, ...identity, heroPos, endedAt, street, orderKey: row.orderKey + String(a.seq).padStart(4, '0') }, identity);
    return { ok: true };
  }
  if (route === 'notebook-remove') {
    await query(db, BOOK, owner, { _id, ...identity }).remove();
    return { ok: true };
  }
  if (route.endsWith('-prompt')) {
    const before = a.seq === 1 ? hand.initial : hand.actions[a.seq - 2];
    return { heroPos, heroCards: row.heroCards, blinds: pick(hand.blinds, ['sb', 'bb']), street, board: a.board.slice(0, boardSize[street]),
      pot: before.pot, stacks: pick(before.stacks, positions), actions: hand.actions.slice(0, a.seq - 1).map(s => pick(s, ['street', 'pos', 'action', 'amount'])) };
  }
  const coach = a.requestId && await one(db, FEEDBACK, owner, { _id: feedbackDoc(owner, a.requestId), ...identity,
    requestId: a.requestId, kind: 'coach', status: 'ok' });
  return { action: a.action, amount: a.amount, comment: coach?.comment || '', rationale: coach?.rationale || '' };
}
async function list(db, name, owner, keys, n, limit) {
  const { data } = await query(db, name, owner).orderBy('orderKey', 'desc').skip((n - 1) * PAGE).limit(limit).field(fields(keys)).get();
  return data.map(row => pick(row, keys));
}
const decisionRoutes = ['notebook-add', 'notebook-remove', 'notebook-prompt', 'notebook-reveal', 'drill-prompt', 'drill-reveal'];
async function dispatch(db, owner, route, input) {
  if (!ownerId(owner)) return invalid();
  switch (route) {
    case 'save': return saveHand(db, owner, input);
    case 'list': return page(input?.page) ? { hands: await list(db, HANDS, owner, summaryKeys, input.page, PAGE) } : invalid();
    case 'notebook-list': {
      if (!exact(input, ['page']) || !page(input.page)) return invalid();
      const rows = await list(db, BOOK, owner, noteKeys, input.page, PAGE + 1);
      return { rows: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
    }
    case 'drill-list': {
      if (!exact(input, [])) return invalid();
      const scenarios = { bbVsBtn: [], facingThreeBet: [], flopCBet: [] };
      for (const h of await list(db, HANDS, owner, ['handId', 'scenarios'], 1, 100)) {
        for (const [k, n] of Object.entries(h.scenarios)) scenarios[k].push({ handId: h.handId, seq: n });
      }
      return { scenarios };
    }
    case 'stats': return statsFormat(input) ? getStats(db, owner, input.period, input.timeZone) : invalid();
    case 'opportunities': {
      const window = opportunityWindow(input);
      return window ? opportunities(db, owner, input, window) : invalid();
    }
    default: {
      if (route === 'get' ? !id(input?.handId) : !decisionRoutes.includes(route) || !decisionRef(input)) return invalid();
      const handKey = input.handId.toLowerCase(), row = await one(db, HANDS, owner, { _id: handDoc(owner, handKey), handKey });
      if (route === 'get') return row ? get(db, owner, row) : missingHand();
      return row ? decision(db, owner, route, input, row) : missingDecision();
    }
  }
}
// Return the desktop success body. The function entry point maps thrown public
// errors to its failure envelope (never return a successful save on DB failure).
async function history(db, owner, route, input) {
  try { return await dispatch(db, owner, route, input); }
  catch (err) {
    if (err instanceof HistoryError) throw err;
    throw new HistoryError(503, '云端历史记录暂不可用');
  }
}
module.exports = { history, saveFeedback, HistoryError };
