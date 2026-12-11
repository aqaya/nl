import { validRoundRecord } from './battle-arena-round.mjs';
import { isHistoryId, isHistoryPage, isNotebookRef, isOpportunityQuery, isSequence, validActionCount } from './battle-history.mjs';
export { isHistoryId, isSequence };

const positions = ['utg', 'hj', 'co', 'btn', 'sb', 'bb'];
const actions = ['fold', 'check', 'call', 'raise', 'bet', 'allin'];
const streets = ['preflop', 'flop', 'turn', 'river'];
const chips = n => Number.isFinite(n) && n >= 0;
const cards = (v, max) => Array.isArray(v) && v.length <= max && v.every(c => typeof c === 'string' && /^[2-9TJQKA][shdc]$/.test(c));
const stacks = v => v && positions.every(pos => chips(v[pos]));
const decisionRoutes = { 'notebook-add': 'notebookAdd', 'notebook-remove': 'notebookRemove',
  'notebook-prompt': 'notebookPrompt', 'notebook-reveal': 'notebookReveal',
  'drill-prompt': 'drillPrompt', 'drill-reveal': 'drillReveal' };

function validHand(h) {
  const date = s => typeof s === 'string' && s.length === 24 && Number.isFinite(Date.parse(s));
  return h && isHistoryId(h.handId) && date(h.startedAt) && date(h.endedAt) && h.endedAt >= h.startedAt &&
    positions.includes(h.heroPos) && Number.isFinite(h.net) && chips(h.pot) && chips(h.blinds?.sb) && chips(h.blinds?.bb) &&
    chips(h.initial?.pot) && cards(h.initial.board, 0) && stacks(h.initial.stacks) && cards(h.board, 5) &&
    Array.isArray(h.seats) && h.seats.length === 6 && new Set(h.seats.map(s => s?.pos)).size === 6 &&
    h.seats.every(s => positions.includes(s?.pos) && chips(s.startStack) && (!Object.hasOwn(s,'endStack') || chips(s.endStack)) && cards(s.holeCards, 2) && s.holeCards.length === 2) &&
    validActionCount(h) && h.actions.every((a, i) => a?.seq === i + 1 &&
      positions.includes(a.pos) && streets.includes(a.street) && actions.includes(a.action) && chips(a.amount) &&
      cards(a.board, 5) && chips(a.pot) && stacks(a.stacks) && (a.requestId == null || isHistoryId(a.requestId))) &&
    Array.isArray(h.winners) && h.winners.length > 0 && h.winners.every(p => positions.includes(p)) &&
    h.payouts && h.winners.every(p => chips(h.payouts[p])) && typeof h.reason === 'string';
}

function validStats(input) {
  if (!['day', 'week', 'month', 'year'].includes(input?.period) || typeof input.timeZone !== 'string' || !input.timeZone || input.timeZone.length > 100) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: input.timeZone }); return true; } catch { return false; }
}

export async function handleHistory(route, input, store, json) {
  if (route === 'round-save' && !validRoundRecord(input) || route === 'round-list' && !isHistoryPage(input?.page) ||
      route === 'opportunities' && !isOpportunityQuery(input) ||
      route === 'stats' && !validStats(input) || route === 'save' && !validHand(input) || route === 'get' && !isHistoryId(input?.handId) ||
      route === 'list' && !isHistoryPage(input?.page) ||
      route === 'notebook-list' && !(isHistoryPage(input?.page) && Object.keys(input).length === 1) ||
      route === 'drill-list' && (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 0) ||
      Object.hasOwn(decisionRoutes, route) && !isNotebookRef(input)) {
    return json(400, { error: '历史牌局请求格式无效' });
  }
  if (!store) return json(503, { error: '未配置本地 MySQL' });
  try {
    if (route === 'round-save') { await store.saveRound(input); return json(200, {saved:true}); }
    if (route === 'round-list') return json(200, await store.listRounds(input.page));
    if (route === 'notebook-list') return json(200, await store.notebookList(input.page));
    if (route === 'drill-list') return json(200, await store.drillList());
    if (Object.hasOwn(decisionRoutes, route)) {
      const result = await store[decisionRoutes[route]](input);
      return result ? json(200, result) : json(404, { error: '没有这条玩家决策记录' });
    }
    if (route === 'save') {
      await store.saveHand(input);
      return json(200, { saved: true });
    }
    if (route === 'opportunities') return json(200, await store.getOpportunities(input));
    if (route === 'stats') return json(200, await store.getStats(input.period, input.timeZone));
    if (route === 'list') return json(200, { hands: await store.listHands(input.page) });
    const record = await store.getHand(input.handId);
    if (!record) return json(404, { error: '没有这手已结算的牌局' });
    const feedback = record.feedback.filter(f => {
      const step = record.hand.actions[f.seq - 1];
      return f.handId === record.hand.handId && step?.requestId === f.requestId && f.kind === (step?.pos === record.hand.heroPos ? 'coach' : 'decision');
    });
    return json(200, { hand: record.hand, feedback });
  } catch {
    return json(503, { error: '本地 MySQL 暂不可用' });
  }
}
