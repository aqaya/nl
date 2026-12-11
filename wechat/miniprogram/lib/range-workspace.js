const {parseRangeString, comboCount} = require('./range');
const {OPEN_RANGES, RANGE_DB} = require('./range-charts');
const {RANKS, SUIT_NAMES, handKey, getActionPercent, availableCombosForHand, totalCombosForCell, analyzeCombosVsBoard, buildStatsCombos} = require('./range-board');

const HANDS = Array.from({length:169}, (_, i) => handKey(Math.floor(i / 13), i % 13));
const DECK = [].concat(...SUIT_NAMES.map(s => RANKS.map(r => r + s)));
const PRESET_POS = ['utg','hj','co','btn','sb'];
const ACTIONS = ['raise','call','allin','fold'];
const labels = {raise:'加注',call:'跟注',allin:'全下',fold:'弃牌',none:'中性'};
const typeOf = h => h.length === 2 ? 'pair' : h.endsWith('s') ? 'suited' : 'off';
const fmt = n => Number(n.toFixed(2));
const pctOf = a => getActionPercent(a) ?? 100;
const baseOf = a => (a || 'fold').split(':')[0];
const actionOf = (a,p) => a === 'fold' || p === 100 ? a : `${a}:${p}`;
const freq = n => n !== '' && Number.isFinite(Number(n)) && n >= 0 && n <= 100;
function assign(range, hand, action) {
  if (action === 'fold') delete range[hand]; else range[hand] = action;
}
function rangeFrom(text, action = 'raise', weight = 100) {
  const range = {};
  for (const token of text.trim().split(/[,，\s]+/)) {
    for (const [h, p] of parseRangeString(token)) range[h] = actionOf(action, token.includes(':') ? p : weight);
  }
  return range;
}
function serializePreset(grid) {
  return Object.keys(grid).filter(h => baseOf(grid[h]) === 'raise' && pctOf(grid[h]) >= 50).join(', ');
}
function preset(pos, saved) {
  const str = typeof saved[pos] === 'string' ? saved[pos] : OPEN_RANGES['6max-100bb'][pos];
  const range = {};
  for (const [h,p] of parseRangeString(str)) if (p >= 50) range[h] = 'raise';
  return range;
}
function lookup(game, pos, situation) {
  const open = OPEN_RANGES[game];
  if (!open || !(pos in open)) return undefined;
  if (situation === 'open') return open[pos];
  const db = RANGE_DB[game];
  const seat = pos === 'hj' && db.hj?.[situation] === undefined && /^(6max|mtt)-/.test(game) ? 'mp' : pos;
  return db[seat]?.[situation];
}
function randomStage(board, stage, rng = Math.random) {
  const slots = {flop:[0,1,2],turn:[3],river:[4]}[stage];
  const targets = slots.every(i => board[i]) ? slots : slots.filter(i => !board[i]);
  const next = board.slice();
  targets.forEach(i => { next[i] = ''; });
  const pool = DECK.filter(c => !next.includes(c));
  targets.forEach(i => { next[i] = pool.splice(Math.floor(rng() * pool.length),1)[0]; });
  return next;
}
function randomRange() {
  const pool = HANDS.slice(), out = [];
  const n = 4 + Math.floor(Math.random() * 12);
  while (out.length < n) out.push(pool.splice(Math.floor(Math.random() * pool.length),1)[0]);
  return out.join(', ');
}
function newWorkspace() {
  return {grid:{}, table:{}, counts:{}, used:{}, board:['','','','',''], seeded:false};
}
function syncFromGrid(w) {
  w.table = {...w.grid}; w.seeded = true;
  // Counts and checkmarks belong to the table, not the grid. Keep edits to
  // surviving hands, but do not let removed hands resurrect stale overrides.
  for (const bag of [w.counts,w.used]) for (const h of Object.keys(bag)) if (!w.table[h]) delete bag[h];
}
function syncToGrid(w) {
  w.grid = {};
  for (const h of Object.keys(w.table)) if (baseOf(w.table[h]) !== 'none') w.grid[h] = w.table[h];
}
function resetTable(w) {
  w.table = {}; HANDS.forEach(h => { w.table[h] = 'none'; });
  w.counts = {}; w.used = {}; w.seeded = true;
}
function removeHand(w,h) {
  delete w.table[h]; delete w.counts[h]; delete w.used[h];
}
function tableRow(w, key, board = w.board.filter(Boolean)) {
  const a = w.table[key], count = comboCount(key), pct = pctOf(a);
  const total = totalCombosForCell({key, action:a, count}, board);
  const raw = w.counts[key] ?? count;
  return {key, group:typeOf(key), action:baseOf(a), label:labels[baseOf(a)], pct, count, raw, total,
    effective: Math.min(raw * pct / 100, total), used:!!w.used[key], active:!!a};
}
function breakdown(w) {
  const board = w.board.filter(Boolean), groups = {}, rows = [];
  let possible = 0, used = 0;
  for (const key of HANDS) {
    const row = tableRow(w,key,board), g = groups[row.group] || (groups[row.group] = {used:0,possible:0});
    if (row.active) {
      possible += row.total; g.possible += row.total;
      if (row.used) { used += row.effective; g.used += row.effective; }
    }
    rows.push(row);
  }
  rows.sort((a,b) => RANKS.indexOf(a.key[0])-RANKS.indexOf(b.key[0]) || RANKS.indexOf(a.key[1])-RANKS.indexOf(b.key[1]));
  return {rows, groups, possible, used};
}
function blockers(w) {
  const board = w.board.filter(Boolean);
  if (!board.length) return null;
  let blocked = 0;
  for (const h of Object.keys(w.table)) {
    const available = availableCombosForHand(h,board), diff = comboCount(h)-available;
    if (diff) w.counts[h] = available; else delete w.counts[h];
    blocked += diff;
  }
  return blocked;
}
function gridStats(grid, cards) {
  const board = cards.filter(Boolean), combos = buildStatsCombos(grid, board);
  const legal = combos.length;
  const weighted = Object.entries(grid).reduce((sum,[h,a]) => sum + comboCount(h)*pctOf(a)/100, 0);
  return {weighted, legal, missing:1326-legal, stats:board.length >= 3 && legal ? analyzeCombosVsBoard(combos,board) : null};
}
function recommendation(w,text) {
  const parsed = JSON.parse(String(text).match(/\{[\s\S]*\}/)?.[0] || 'null');
  const hands = Object.keys(w.table);
  // Validate before changing anything; a partial/invalid reply must never erase a user's work.
  if (!parsed || !hands.length || hands.some(h => typeof parsed[h] !== 'number' || !Number.isFinite(parsed[h]))) throw Error('答复缺少有效的逐手组合数');
  let kept = 0;
  for (const h of hands) {
    const row = tableRow(w,h), n = Math.max(0, Math.min(parsed[h],row.effective));
    if (!n) { removeHand(w,h); continue; }
    // AI counts are already weighted; convert back to base counts only once.
    if (n < row.effective) w.counts[h] = n * 100 / row.pct;
    w.used[h] = true; kept += n;
  }
  return kept;
}
module.exports = {HANDS, DECK, PRESET_POS, ACTIONS, labels, fmt, pctOf, baseOf, actionOf, freq, assign, rangeFrom, serializePreset, preset, lookup, randomStage, randomRange, newWorkspace, syncFromGrid, syncToGrid, resetTable, removeHand, tableRow, breakdown, blockers, gridStats, recommendation};
