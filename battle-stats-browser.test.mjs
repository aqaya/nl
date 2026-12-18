import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

// Runs inside a real browser against the production panel with deferred aggregate responses.
async function exercise() {
  const byId = id => document.getElementById(id);
  const panel = byId('statsPage'), period = byId('abStatsPeriod'), refresh = byId('abStatsRefresh');
  const status = byId('abStatsStatus'), results = byId('abStatsResults'), rows = byId('abStatsRows');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(r => setTimeout(r, 0));
  const calls = window.mockRequests;
  const request = async (action, grouping) => {
    const i = calls.length;
    action(); await tick();
    check(calls.length === i + 1, `expected one ${grouping} request, got ${calls.length - i}`);
    const { path, init, resolve } = calls[i];
    const body = JSON.parse(init.body);
    check(path === '/api/history/stats' && init.method === 'POST' && init.mode === 'same-origin' &&
      init.redirect === 'error' && body.period === grouping && body.timeZone === zone, `unexpected request: ${path} ${init.body}`);
    return async (items, code = 200) => {
      resolve({ ok:code === 200, status:code, json:async () => ({ ...body, rows:items }) });
      await tick();
    };
  };
  const select = value => { period.value = value; period.dispatchEvent(new Event('change')); };
  const key = value => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:value, bubbles:true, cancelable:true }));
  const tablist = byId('arenaTab').closest('[role="tablist"]');
  check(tablist, 'arena tab belongs to a tablist');
  const active = (selected, focus = false) => {
    for (const name of ['analysis', 'tools', 'arena', 'stats', 'benchmark', 'exercise']) {
      const tab = byId(name + 'Tab'), page = byId(name + 'Page'), on = name === selected;
      check(tab.closest('[role="tablist"]') === tablist && tab.matches('[role="tab"]') &&
        tab.getAttribute('aria-controls') === page.id && page.matches('[role="tabpanel"]') && page.getAttribute('aria-labelledby') === tab.id,
        `${name} tab association`);
      check(tab.getAttribute('aria-selected') === String(on) && tab.tabIndex === (on ? 0 : -1) && page.hidden === !on &&
        page.checkVisibility() === on, `${name} tab selection and visibility`);
      if (on && focus) check(document.activeElement === tab, `focus should follow ${name}`);
    }
    check(period.checkVisibility() === (selected === 'stats'), 'stats controls visible only on stats page');
  };
  check(panel.contains(period) && panel.contains(rows) && !byId('arenaPage').contains(panel), 'standalone statistics page');
  await tick(); active('analysis');
  byId('arenaTab').click(); await tick(); active('arena');
  check(calls.length === 0, 'startup and opening the arena must not request statistics');
  const r = (hits, opportunities) => ({ hits, opportunities, pct: opportunities ? 100 * hits / opportunities : null });
  const sample = { hands:3, net:-0.5, bb100:-16.6667, profitRate:r(1,3),
    vpip:r(1,2), pfr:r(0,2), threeBet:r(0,0), foldToThreeBet:r(0,0), cBet:r(0,1), foldToCBet:r(0,0),
    steal:r(1,1), checkRaise:r(0,0), wtsd:r(1,2), wsd:r(1,1) };
  byId('arenaTab').focus();
  const day = await request(() => key('ArrowRight'), 'day'); active('stats', true);
  check(refresh.disabled && status.textContent.includes('正在读取') && results.hidden, 'initial loading');
  check(byId('abStatsZone').textContent.includes(zone), 'browser time zone');
  await day([{ ...sample, period:'2026-01-04' }, { ...sample, hands:9, net:3, cBet:r(1,9), period:'2026-01-06' }]);
  const windowSelect = byId('abStatsWindow');
  windowSelect.value = 'all'; windowSelect.dispatchEvent(new Event('change')); await tick();
  check(byId('abStatsMetrics').children.length === 8 && byId('abStatsShowdown').children.length === 2, 'eight HUD metrics and two showdown bars');
  check(byId('abStatsMetrics').querySelector('[data-stat=cBet] strong').textContent === '10%', 'pool opportunities (1/10), not percentages');
  check(byId('abStatsMetrics').querySelector('[data-stat=threeBet] strong').textContent === '—', 'no three-bet opportunities');
  check(byId('abStatsTotal').textContent === '+2.5 BB' && byId('abStatsTrend').querySelector('polyline'), 'actual cumulative profit for selected range');
  check(results.checkVisibility() && rows.rows.length === 2 && rows.rows[0].cells[0].textContent === '2026-01-06', 'daily groups');
  const staleDay = await request(() => refresh.click(), 'day');
  const week = await request(() => select('week'), 'week');
  const textOnly = '2026-W01<img src=x>';
  await week([{ ...sample, period:textOnly }, { ...sample, period:'2026-W02' }]);
  check(results.checkVisibility() && !refresh.disabled && rows.rows.length === 2, 'weekly groups');
  const cells = Array.from(rows.rows[0].cells, cell => cell.textContent);
  check(JSON.stringify(cells) === JSON.stringify(['2026-W02', '3', '-0.5', '-16.67', '33.33% (1/3)', '50% (1/2)', '0% (0/2)', '— (0/0)']), 'sorted cells: ' + cells);
  check(rows.rows[1].cells[0].textContent === textOnly && !rows.querySelector('img'), 'labels must remain text');
  await staleDay([]);
  check(results.checkVisibility() && rows.rows.length === 2 && rows.rows[0].cells[0].textContent === '2026-W02', 'ignore stale day response');
  const month = await request(() => select('month'), 'month'); await month([]);
  check(results.hidden && !rows.rows.length && status.textContent.includes('暂无'), 'empty state');
  const year = await request(() => select('year'), 'year'); await year([], 503);
  check(results.hidden && status.textContent.includes('MySQL') && !refresh.disabled, 'MySQL unavailable');
  const retry = await request(() => refresh.click(), 'year'); await retry([{ ...sample, period:'2025' }]);
  check(results.checkVisibility() && rows.rows.length === 1 && rows.rows[0].cells[0].textContent === '2025', 'refresh after unavailable');
  const beforeLeaving = calls.length;
  byId('statsTab').focus(); key('Home'); await tick(); active('analysis', true);
  check(calls.length === beforeLeaving, 'leaving statistics must not fetch');
  key('End'); await tick(); active('exercise', true);
  key('ArrowLeft'); await tick(); active('benchmark', true);
  check(calls.length === beforeLeaving, 'opening exercise and benchmark must not start a request');
  const reentered = await request(() => key('ArrowLeft'), 'year'); active('stats', true);
  await reentered([{ ...sample, period:'2026' }]);
  check(period.value === 'year' && results.checkVisibility() && rows.rows.length === 1 && rows.rows[0].cells[0].textContent === '2026', 'fresh data on re-entry');
  const rolling = await request(() => { windowSelect.value = 'last30'; windowSelect.dispatchEvent(new Event('change')); }, 'day');
  function dayAgo(days) {
    const d = new Date(); d.setDate(d.getDate() - days);
    return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
  }
  await rolling([ { ...sample, period:dayAgo(0), net:4 }, { ...sample, period:dayAgo(29), net:-1 }, { ...sample, period:dayAgo(30), net:100 } ]);
  check(byId('abStatsTotal').textContent === '+3 BB' && rows.rows[0].cells[0].textContent === '2026', 'rolling 30 local dates independent of yearly table');
}

// Exercise the public drill-down controls with a real, parked live hand and deferred HTTP replies.
async function exerciseOpportunities() {
  const el = id => document.getElementById(id);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const calls = window.mockRequests;
  let consumed = 0;
  function take(path, expected) {
    const call = calls[consumed++];
    check(call?.path === path && call.init.method === 'POST', `expected POST ${path}, got ${call?.path}`);
    const body = JSON.parse(call.init.body);
    check(Object.keys(body).length === Object.keys(expected).length && Object.keys(expected).every(k =>
      JSON.stringify(body[k]) === JSON.stringify(expected[k])), `unexpected ${path} body: ${call.init.body}; expected ${JSON.stringify(expected)}`);
    return async (data, status = 200) => {
      call.resolve({ ok:status === 200, status, json:async () => data });
      await tick();
    };
  }
  const click = async button => {
    check(button?.checkVisibility() && !button.disabled, `expected available ${button?.id || 'button'}`);
    button.click(); await tick();
  };
  const select = async (id, value) => {
    const input = el(id); input.value = value;
    check(input.value === value, `missing option ${value}`);
    input.dispatchEvent(new Event('change')); await tick();
  };
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dayAgo = days => {
    const date = new Date(); date.setDate(date.getDate() - days);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  };
  const stat = { hits:1, opportunities:2, pct:50 };
  const sample = period => ({ period, hands:2, net:1, bb100:50, profitRate:stat, vpip:stat, pfr:stat, threeBet:stat,
    foldToThreeBet:stat, cBet:stat, foldToCBet:stat, steal:stat, checkRaise:stat, wtsd:stat, wsd:stat });
  const open = metric => click(document.querySelector(`[data-stat="${metric}"] button`));
  const chance = (metric, period, from, to, cursor = null) => take('/api/history/opportunities', { metric, period, timeZone, from, to, cursor });
  const buttons = () => [...document.querySelectorAll('#abStatsChanceList button')];
  const status = el('abStatsChanceStatus'), more = el('abStatsChanceMore');
  const live = () => JSON.stringify([autoBattle.active, autoBattle.handOver, autoBattle.capture.handId, autoBattle.actorIdx,
    autoBattle.seats, autoBattle.pot, autoBattle.deck, autoBattle.board, autoBattle.actionHistory, autoBattle.stats, el('abActions').textContent]);
  await click(el('arenaTab'));
  el('abUserPos').value = 'utg'; await click(el('abStartBtn'));
  check(autoBattle.active && autoBattle.seats[autoBattle.actorIdx].isUser, 'parked at live hero turn');
  const parked = live();
  await click(el('statsTab'));
  const today = dayAgo(0), first = dayAgo(29), year = today.slice(0, 4), years = [year, String(Number(year) - 1)];
  const daily = { period:'day', timeZone, rows:[dayAgo(2), dayAgo(7)].map(sample) };
  await take('/api/history/stats', { period:'day', timeZone })(daily);
  await select('abStatsWindow', 'all');
  await select('abStatsPeriod', 'year');
  await take('/api/history/stats', { period:'year', timeZone })({ period:'year', timeZone, rows:years.map(sample) });
  // Rolling queries must use local day bounds, even when the table groups by year and neither boundary has a hand.
  await select('abStatsWindow', 'last30');
  await take('/api/history/stats', { period:'day', timeZone })(daily);
  await open('vpip');
  check(status.checkVisibility() && /正在|加载|读取/.test(status.textContent), 'loading opportunities');
  await chance('vpip', 'day', first, today)({ rows:[], nextCursor:null });
  check(!buttons().length && !more.checkVisibility() && /无|没有/.test(status.textContent), 'terminal empty range');
  for (const [value, bound] of [['latest', years[0]], [years[1], years[1]]]) {
    await select('abStatsWindow', value); await open('vpip');
    await chance('vpip', 'year', bound, bound)({ rows:[], nextCursor:null });
  }
  await select('abStatsWindow', 'all');
  await open('vpip');
  const stale = chance('vpip', 'year', null, null);
  await open('pfr');
  const miss = { handId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', endedAt:new Date().toISOString(), heroPos:'co', step:3, street:'preflop', action:'call', hit:false };
  const hit = { ...miss, handId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', action:'raise', hit:true };
  const cursor = { endedAt:miss.endedAt, handId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
  const next = { endedAt:hit.endedAt, handId:hit.handId }, last = { endedAt:miss.endedAt, handId:miss.handId };
  await chance('pfr', 'year', null, null)({ rows:[], nextCursor:cursor });
  await stale({ rows:[hit], nextCursor:null });
  check(!buttons().length && more.checkVisibility() && !more.disabled && /继续|更多/.test(status.textContent),
    'empty scan page is not exhausted; stale VPIP ignored');
  await click(more);
  await chance('pfr', 'year', null, null, cursor)({ rows:[hit], nextCursor:next });
  await click(more);
  await chance('pfr', 'year', null, null, next)({}, 503);
  check(buttons().length === 1 && /重试|失败|不可用/.test(status.textContent), 'failed continuation keeps the first row and reports an error');
  await click(more);
  await chance('pfr', 'year', null, null, next)({ rows:[miss], nextCursor:last });
  const labels = () => buttons().map(b => b.innerText);
  const [hitLabel, missLabel] = labels();
  check(buttons().length === 2 && /命中/.test(hitLabel) && !/未命中/.test(hitLabel) && /未命中/.test(missLabel), 'rows distinguish hit from miss: ' + labels());
  const details = () => JSON.stringify([labels(), status.innerText, el('abStatsChanceTitle').innerText,
    el('abStatsRows').innerText, el('abStatsCoverage').innerText, el('abStatsTotal').innerText]);
  const before = details();
  const target = buttons()[1];
  target.scrollIntoView({ block:'center' });
  const box = target.getBoundingClientRect(), middle = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  check(innerWidth <= 520 && box.left >= 0 && box.right <= innerWidth && target.contains(middle), 'result is reachable at narrow viewport');
  await click(target);
  const hand = { ...miss, startedAt:miss.endedAt, seats:[{ pos:'co', holeCards:['Ac','Kd'] }], actions:
    [['utg','raise'], ['hj','fold'], ['co','call'], ['btn','fold']].map(([pos, action], i) => ({ seq:i+1, pos, action, street:'preflop' })) };
  // List loading on history open is optional and independent of the targeted hand read.
  let reads = 0, lists = 0;
  while (consumed < calls.length) {
    if (calls[consumed].path === '/api/history/list') { lists++; await take('/api/history/list', { page:1 })({ hands:[] }); }
    else { reads++; await take('/api/history/get', { handId:miss.handId })({ hand, feedback:[] }); }
  }
  check(reads === 1 && lists <= 1 && el('arenaPage').checkVisibility() && el('abHistoryReplay').checkVisibility(), 'targeted history replay opens in arena');
  check(Number(el('abReplaySeek').value) === miss.step && /CO.*call/.test(el('abReplayAction').innerText), 'opened absolute action 3, not result index');
  check(live() === parked, 'history jump altered live hand');
  await click(el('abReturnToStats'));
  check(calls.length === consumed && el('statsPage').checkVisibility() && el('abStatsWindow').value === 'all' && el('abStatsPeriod').value === 'year', 'return restores scope without refetch');
  check(before === details() && document.activeElement === buttons()[1], 'return restores original rows, summary, status and focus');
  await click(more);
  await chance('pfr', 'year', null, null, last)({ rows:[], nextCursor:null });
  check(buttons().length === 2 && !more.checkVisibility() && calls.length === consumed && live() === parked, 'restored cursor exhausts without changing live state');
  await open('vpip');
  const resign = { ...miss, action:'resign', step:1 };
  await chance('vpip', 'year', null, null)({ rows:[resign], nextCursor:null });
  check(/未命中.*翻牌前.*提前弃牌并结算/.test(buttons()[0].innerText), 'early fold is a named VPIP miss');
  await click(buttons()[0]);
  await take('/api/history/get', { handId:resign.handId })({ hand:{ ...hand, actions:[], reason:'提前弃牌，按当前牌力结算' }, feedback:[] });
  check(/最终结算/.test(el('abReplayStep').innerText) && live() === parked, 'no-action early fold links directly to settlement');
}

async function exerciseNotebook() {
  const el = id => document.getElementById(id), nb = suffix => el('abNotebook' + suffix);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const click = async button => {
    check(button?.checkVisibility() && !button.disabled, `expected available ${button?.id || button?.textContent}`);
    button.click(); await tick();
  };
  const calls = window.mockRequests;
  let index = 0;
  const take = (endpoint, expected) => {
    const call = calls[index++];
    check(call?.path === '/api/history/' + endpoint && call.init.method === 'POST' && call.init.redirect === 'error' &&
      call.init.mode === 'same-origin', `expected ${endpoint}, got ${call?.path}`);
    const body = JSON.parse(call.init.body);
    check(Object.keys(body).length === Object.keys(expected).length && Object.keys(expected).every(k => body[k] === expected[k]), call.init.body);
    return async (data, code = 200) => { call.resolve({ ok:code === 200, status:code, json:async () => data }); await tick(); };
  };
  const request = (op, body) => take('notebook-' + op, body);
  const handId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ref = {handId, seq:2}, heroPos = 'co', street = 'flop';
  const row = {...ref, endedAt:new Date().toISOString(), heroPos, street};
  const live = () => JSON.stringify([autoBattle.capture, autoBattle.deck, autoBattle.board, autoBattle.seats,
    autoBattle.pot, autoBattle.actorIdx, autoBattle.actionHistory, autoBattle.stats, el('abActions').innerText]);
  await click(el('arenaTab')); el('abUserPos').value = 'utg'; await click(el('abStartBtn'));
  check(autoBattle.active && autoBattle.seats[autoBattle.actorIdx].isUser, 'parked on live hero turn');
  const parked = live();
  await click(el('abSavedHistory').querySelector('summary'));
  await take('list', {page:1})({hands:[{...row, net:55, winners:['co']}]});
  await click(el('abHistoryList').querySelector('button'));
  const actions = [{seq:1, pos:'bb', action:'bet', amount:3, street}, {...ref, pos:heroPos, action:'raise', amount:19, street, requestId:'original'}];
  await take('get', {handId})({hand:{...row, actions, seats:[{pos:heroPos,holeCards:['Ad','Ks']},{pos:'bb',holeCards:['2h','2c']}],
    reason:'SECRET_RESULT', winners:['co'], board:['Qs','Js','8c','4d','5s']}, feedback:[{...ref, kind:'coach', requestId:'original', comment:'REPLAY_COACH'}]});
  check(!nb('Save').checkVisibility(), 'no save at initial snapshot');
  await click(el('abReplayNext')); check(!nb('Save').checkVisibility(), 'no save at opponent step');
  await click(el('abReplayNext')); await click(nb('Save'));
  await request('add', ref)({}, 503); check(nb('SaveStatus').innerText.includes('失败'), 'save error and retry');
  await click(nb('Save')); await request('add', ref)({ok:true});
  check(nb('SaveStatus').innerText.includes('已收藏'), 'save succeeded');
  await click(nb('Save')); const duplicate = request('add', ref);
  await click(el('abReplayNext')); await duplicate({ok:true});
  check(!nb('Save').checkVisibility() && !nb('SaveStatus').textContent && el('abReplaySummary').innerText.includes('SECRET_RESULT'), 'final step ignores stale add');
  await click(el('statsTab'));
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  await take('stats', {period:'day', timeZone})({period:'day',timeZone,rows:[]});
  await click(nb('Open')); await request('list',{page:1})({},503);
  check(nb('ListStatus').innerText.includes('失败'), 'available without aggregate rows; list error');
  await click(nb('Refresh')); const staleList = request('list',{page:1});
  await click(nb('Refresh')); await request('list',{page:1})({rows:[row],hasMore:true});
  await staleList({rows:[],hasMore:false}); await click(nb('Next'));
  await request('list',{page:2})({rows:[],hasMore:false}); check(nb('Next').disabled, 'terminal pagination');
  await click(nb('Prev')); await request('list',{page:1})({rows:[row],hasMore:false});
  const [redo, remove] = nb('Rows').querySelectorAll('button');
  // Even an oversized snapshot must stop at the target street and before the target action.
  const prompt = {heroPos, street, heroCards:['Ad','Ks'], board:['Qs','Js','8c','4d','5s'], blinds:{sb:0.5,bb:1}, pot:11, stacks:{bb:90,co:83},
    actions, reason:'SECRET_RESULT', comment:'REPLAY_COACH'};
  await click(redo); const stalePrompt = request('prompt',ref); await click(nb('Back'));
  await click(redo); await request('prompt',ref)({},404);
  check(nb('Retry').checkVisibility() && !nb('Question').checkVisibility(), 'missing prompt is retryable');
  await click(nb('Retry')); await request('prompt',ref)(prompt);
  await stalePrompt({...prompt,pot:12345});
  check(nb('Spot').innerText.includes('11 BB') && !nb('Spot').innerText.includes('12345') && nb('Actions').innerText.includes('3BB'), 'current pre-action snapshot');
  check(nb('Actions').children.length === 1 && !nb('Spot').innerText.includes(abCardLabel('4d')), 'future streets and target action excluded');
  check(!el('abStatsPanel').checkVisibility() && !el('arenaPage').checkVisibility() && !/SECRET_RESULT|REPLAY_COACH|19 BB/.test(document.body.innerText), 'practice isolated from final replay, answer, coach and stats');
  await click(nb('Submit')); nb('Answer').value = '   '; await click(nb('Submit'));
  check(index === calls.length && !nb('Comparison').innerText, 'blank and whitespace answers cannot reveal');
  nb('Answer').value = 'call 3 BB'; await click(nb('Submit')); const staleReveal = request('reveal',ref);
  await click(nb('Back')); await click(redo); await request('prompt',ref)(prompt);
  await staleReveal({action:'fold',comment:'STALE'});
  check(nb('Answer').value === '' && !nb('Comparison').textContent, 'reopening resets answer and invalidates previous reveal');
  nb('Answer').value = 'raise to 9.5 BB'; await click(nb('Submit')); await request('reveal',ref)({},503);
  check(nb('PracticeStatus').innerText.includes('失败') && nb('Answer').value === 'raise to 9.5 BB', 'reveal failure preserves answer for retry');
  await click(nb('Submit')); await request('reveal',ref)({action:'raise',amount:19,comment:'EXACT <img>',rationale:'REASON'});
  check(['raise to 9.5 BB','raise · 19 BB','EXACT <img>','REASON'].every(s => nb('Comparison').innerText.includes(s)) &&
    !nb('Comparison').querySelector('img'), 'compare submitted move and exact archived response as text');
  await click(nb('Back')); check(document.activeElement === redo, 'back restores list focus');
  let confirms = 0; window.confirm = () => ++confirms > 1;
  await click(remove); check(confirms === 1 && calls.length === index, 'cancel removal does not write');
  await click(remove); await request('remove',ref)({},503); check(nb('ListStatus').innerText.includes('失败'), 'remove failure retryable');
  await click(remove); await request('remove',ref)({ok:true}); await request('list',{page:1})({rows:[],hasMore:false});
  check(!nb('Rows').children.length && nb('ListStatus').innerText.includes('暂无'), 'removed from notebook');
  await click(el('arenaTab'));
  check(live() === parked && index === calls.length, 'no live mutation, inference, or unexpected requests');
}

async function exerciseScenarioDrill() {
  const el = id => document.getElementById(id), nb = name => el('abNotebook' + name);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const click = async button => {
    check(button?.checkVisibility() && !button.disabled, `expected available ${button?.id || 'scenario button'}`);
    button.click(); await tick();
  };
  const calls = window.mockRequests;
  let index = 0;
  const take = endpoint => {
    const call = calls[index++];
    check(call?.path === '/api/history/' + endpoint && call.init.method === 'POST', `expected ${endpoint}, got ${call?.path}`);
    return { body:JSON.parse(call.init.body), reply:async (data, status = 200) => {
      call.resolve({ ok:status === 200, status, json:async () => data }); await tick();
    } };
  };
  const quiet = message => check(index === calls.length, `${message}: unexpected ${calls[index]?.path}`);
  const refs = [{handId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', seq:2}, {handId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', seq:3}];
  const decision = endpoint => {
    const { body, reply } = take(endpoint);
    const i = refs.findIndex(ref => ref.handId === body.handId && ref.seq === body.seq);
    check(i !== -1 && Object.keys(body).length === 2, `unexpected ${endpoint} reference: ${JSON.stringify(body)}`);
    return { i, reply };
  };
  const prompt = i => ({ heroPos:'bb', street:'preflop', heroCards:['Ad','Ks'], board:[], blinds:{sb:0.5,bb:1},
    actions:[{seq:1,pos:'btn',action:'raise',amount:3,street:'preflop'}], stacks:{bb:99}, pot:11 + i });
  const showPrompt = async ({i, reply}) => {
    await reply(prompt(i));
    check(nb('Practice').checkVisibility() && nb('Question').checkVisibility() && nb('Spot').innerText.includes(`${11 + i} BB`),
      `practice must display the snapshot for decision ${i}`);
    quiet('showing a prompt must not fetch the answer');
  };
  const enterStats = async () => {
    await click(el('statsTab'));
    const {body, reply} = take('stats'); await reply({...body, rows:[]}); quiet('entering stats');
  };
  const open = async (key = null, samples = refs) => {
    const scenarios = {bbVsBtn:[], facingThreeBet:[], flopCBet:[]};
    if (key) scenarios[key] = samples;
    await click(el('abDrillOpen'));
    await take('drill-list').reply({scenarios});
    const buttons = [...el('abDrillRows').querySelectorAll('button')];
    check(buttons.length === 3 && buttons.every((b, i) => b.checkVisibility() && b.disabled === !Object.values(scenarios)[i].length),
      'expect three scenario buttons in order; empty scenarios must be disabled');
    quiet('listing scenarios'); return buttons;
  };
  const answers = ['弃牌，不跟注', '加注到 9 BB'], actions = ['call','raise'], notes = ['COACH_A','COACH_B'];
  await enterStats();
  const [start] = await open('bbVsBtn'); await click(start);
  const failed = decision('drill-prompt'); await failed.reply({}, 503);
  check(nb('Retry').checkVisibility() && !nb('Question').checkVisibility(), 'failed drill prompt must be retryable, not answerable');
  await click(nb('Retry'));
  const first = decision('drill-prompt'); check(first.i === failed.i, 'retry must load the same decision');
  await showPrompt(first);
  el('abDrillReason').value = '位置不利'; nb('Answer').value = answers[first.i]; await click(nb('Submit'));
  const second = decision('drill-prompt'); check(second.i !== first.i, 'second question must be a different decision');
  await showPrompt(second);
  check(nb('Answer').value === '' && !nb('Comparison').innerText.trim(), 'advance without carrying over or comparing the first answer');
  let confirms = 0; window.confirm = () => { confirms++; return false; };
  nb('Answer').value = answers[second.i]; await click(nb('Back'));
  check(confirms === 1 && nb('Question').checkVisibility() && nb('Answer').value === answers[second.i], 'cancel exit must preserve the unfinished session');
  quiet('cancel exit');
  await click(nb('Submit'));
  await decision('drill-reveal').reply({}, 503);
  check(nb('Retry').checkVisibility() && !el('abDrillReview').checkVisibility(), 'failed review must keep the completed answers for retry');
  await click(nb('Retry'));
  const revealed = new Set();
  for (let n = 0; n < refs.length; n++) {
    const {i, reply} = decision('drill-reveal');
    check(!revealed.has(i), 'duplicate reveal'); revealed.add(i);
    await reply({action:actions[i], comment:notes[i]});
  }
  const review = el('abDrillReview');
  check(review.checkVisibility() && [...answers, ...actions, ...notes, '位置不利'].every(s => review.innerText.includes(s)),
    'final review must show both submitted answers, original actions and coaching');
  quiet('finished drill');

  // Start another session to exercise a confirmed exit without revealing unfinished decisions.
  await click(nb('Back'));
  const many = Array.from({length:12}, (_, i) => ({handId:crypto.randomUUID(), seq:i + 1}));
  const cap = (await open('flopCBet', many))[2]; check(cap.textContent.includes('12'), 'display total available, not group size');
  await click(cap);
  const picked = new Set();
  for (let n = 1; n <= 10; n++) {
    const {body, reply} = take('drill-prompt');
    check(many.some(r => r.handId === body.handId && r.seq === body.seq) && !picked.has(body.handId), 'ten distinct real references');
    picked.add(body.handId); await reply(prompt(0)); nb('Answer').value = '跟注'; await click(nb('Submit'));
  }
  for (let n = 0; n < 10; n++) {
    const {body, reply} = take('drill-reveal'); check(picked.delete(body.handId), 'review sampled hands only'); await reply({action:'call'});
  }
  quiet('ten-hand limit'); await click(nb('Back'));
  await click(el('arenaTab')); await enterStats();
  const [, restart] = await open('facingThreeBet'); await click(restart); await showPrompt(decision('drill-prompt'));
  window.confirm = () => { confirms++; return true; };
  nb('Answer').value = 'unfinished'; await click(nb('Back'));
  check(confirms === 2 && !nb('Practice').checkVisibility() && el('abStatsPanel').checkVisibility(), 'confirm exit returns to my data');
  quiet('discarded drill');
  await click(el('arenaTab')); await enterStats();
  for (const button of await open()) button.click();
  await tick(); quiet('empty scenario clicks');
  check(!nb('Practice').checkVisibility(), 'empty scenarios cannot start a session');

  // The same form must still perform the notebook’s single-question, immediate reveal.
  await click(nb('Open'));
  await take('notebook-list').reply({rows:[{...refs[0], endedAt:new Date().toISOString(), heroPos:'bb',street:'preflop'}], hasMore:false});
  await click(nb('Rows').querySelector('button'));
  const saved = decision('notebook-prompt'); check(saved.i === 0, 'open the saved decision'); await showPrompt(saved);
  nb('Answer').value = 'saved answer'; await click(nb('Submit'));
  const comparison = decision('notebook-reveal'); check(comparison.i === 0, 'reveal the saved decision');
  await comparison.reply({action:'fold',comment:'NOTEBOOK_ONLY'});
  check(nb('Comparison').checkVisibility() && ['saved answer','fold','NOTEBOOK_ONLY'].every(s => nb('Comparison').innerText.includes(s)) &&
    !review.checkVisibility(), 'notebook reveals immediately in its own comparison, not the drill review');
  quiet('notebook regression');
}

// A saved six-handed game, not a live table state. Every action carries the public
// snapshot AFTER it (calls pay a delta; bets/raises record the street total).
function riverHand({ river = [['sb','bet',10], ['bb','call',10]], heroStack = 100, multiway = false } = {}) {
  const heroPos = 'bb', board = ['As','9h','7d','4c','2s'];
  const seats = [['utg','3d','6h'], ['hj','4h','5h'], ['co','8d','Td'], ['btn','Jc','Th'], ['sb','Qh','Qd'], ['bb','Ad','Kc']]
    .map(([pos, ...holeCards]) => ({ pos, holeCards, startStack:pos === heroPos ? heroStack : 100 }));
  const stacks = Object.fromEntries(seats.map(s => [s.pos, s.startStack]));
  const blinds = { sb:0.5, bb:1 }; stacks.sb -= blinds.sb; stacks.bb -= blinds.bb;
  const initial = { pot:1.5, stacks:{...stacks}, board:[] }, actions = [];
  let pot = initial.pot;
  function street(name, count, moves, posted = {}) {
    const inFront = {...posted};
    for (const [pos, action, amount = 0] of moves) {
      const paid = action === 'call' ? amount : ['bet','raise','allin'].includes(action) ? amount - (inFront[pos] || 0) : 0;
      stacks[pos] -= paid; pot += paid; inFront[pos] = (inFront[pos] || 0) + paid;
      actions.push({ seq:actions.length + 1, street:name, pos, action, amount, pot, stacks:{...stacks}, board:board.slice(0, count),
        source:pos === heroPos ? '玩家' : '本地' });
    }
  }
  street('preflop', 0, [['utg','fold'], ['hj','fold'], ['co','fold'], multiway ? ['btn','call',1] : ['btn','fold'],
    ['sb','raise',10], ['bb','call',9], ...(multiway ? [['btn','call',9]] : [])], blinds);
  const checks = (multiway ? ['sb','bb','btn'] : ['sb','bb']).map(pos => [pos,'check']);
  street('flop', 3, checks); street('turn', 4, checks); street('river', 5, river);
  const heroFold = river.some(([p,a]) => p === heroPos && a === 'fold');
  const winner = heroFold ? 'sb' : heroPos; // BB's pair of aces beats SB's queens at showdown.
  const putIn = pos => seats.find(s => s.pos === pos).startStack - stacks[pos];
  const refund = Math.max(0, putIn('sb') - putIn('bb'));
  const payouts = { [winner]:pot - refund }; payouts.sb = (payouts.sb || 0) + refund;
  return { handId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', startedAt:'2026-12-01T12:00:00Z', endedAt:'2026-12-01T12:01:00Z',
    heroPos, seats, initial, blinds, actions, board, pot, payouts, winners:[winner], net:(payouts.bb || 0) - putIn('bb') };
}

async function exerciseRiverPrices(hands) {
  const check = (ok, message) => { if (!ok) throw Error(message); };
  function price(hand, step, pot, cost, finalPot) {
    const spot = abRiverCallSpot(hand, step), label = `step ${step} facing ${pot}: ${JSON.stringify(spot)}`;
    check(spot && spot.pot === pot && spot.cost === cost && spot.finalPot === finalPot &&
      Math.abs(spot.threshold - cost / finalPot) < 1e-10, label);
    check(JSON.stringify(Object.keys(spot).sort()) === JSON.stringify(['board','cost','finalPot','heroCards','pot','threshold']),
      'unexpected data in the pre-decision spot: ' + label);
    check(JSON.stringify(spot.heroCards) === JSON.stringify(['Ad','Kc']) &&
      JSON.stringify(spot.board) === JSON.stringify(hand.board), 'wrong known cards: ' + label);
  }
  const { call, fold, raise, changedCards, reraise, short, multi, checked } = hands;
  const decision = call.actions.length;
  // These snapshots have different resulting pots/stacks and different cards at showdown.
  for (const hand of [call, fold, raise, changedCards]) price(hand, decision, 30, 10, 40);
  // SB bet 5, BB raised to 15, SB reraised to 35: BB already has 15 in.
  price(reraise, reraise.actions.length, 70, 20, 90);
  // SB bet 50 into 20; BB has only 7 left. The unmatched 43 cannot be won.
  price(short, short.actions.length, 70, 7, 34);
  for (const [hand, step] of [[call,0], [call,6], [call,decision - 1], [call,decision + 1],
    [multi,multi.actions.length - 1], [checked,checked.actions.length]]) {
    check(abRiverCallSpot(hand, step) === null, `ineligible ${hand.actions[step - 1]?.street} step ${step} offered a call`);
  }
}

async function exerciseRiverEquity(hand) {
  const spot = abRiverCallSpot(hand, hand.actions.length);
  function result(range, combos, equity) {
    const r = abRiverCallEquity(spot, range);
    if (!r || r.combos !== combos || Math.abs(r.equity - equity) > 1e-10 || !Number.isFinite(r.equity) ||
      !Number.isFinite(r.ev) || Math.abs(r.ev - (40 * equity - 10)) > 1e-10) throw Error(`${range}: ${JSON.stringify(r)}`);
  }
  result('QQ', 6, 1); // Includes the actual SB cards: only hero and board are blockers.
  result('AA', 1, 0); // One ace on the board, one in hero's hand.
  result('AKs, AKo', 6, 0.5); // Two remaining aces x three remaining kings; all chop.
  result('AA, QQ:50, AKs:25, AKo:25', 13, (3 + 0.75) / (1 + 3 + 1.5));
  for (const range of ['', 'not-a-range', 'QQ:0', 'AdQh', 'AsQh']) {
    if (abRiverCallEquity(spot, range) !== null) throw Error(`no legal combos expected for ${range}`);
  }
}

async function exerciseRiverReplay(hand) {
  const el = id => document.getElementById(id), call = name => el('abReplayCall' + name);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const click = async button => {
    check(button?.checkVisibility() && !button.disabled, `expected available ${button?.id || 'button'}`);
    button.click(); await tick();
  };
  let consumed = 0;
  async function reply(path, body, payload) {
    const req = window.mockRequests[consumed++];
    check(req?.path === '/api/history/' + path && req.init.method === 'POST' && req.init.body === JSON.stringify(body), `expected ${path}`);
    req.resolve({ ok:true, status:200, json:async () => payload }); await tick();
  }
  await click(el('arenaTab')); await click(el('abSavedHistory').querySelector('summary'));
  const { handId, startedAt, heroPos, net, winners, pot } = hand;
  await reply('list', {page:1}, {hands:[{ handId, startedAt, heroPos, net, winners, pot, heroCards:['Ad','Kc'] }]});
  await click(el('abHistoryList').querySelector('button')); await reply('get', {handId}, {hand, feedback:[]});
  const eligible = hand.actions.length;
  for (let step = 0; step < eligible; step++) {
    check(Number(el('abReplaySeek').value) === step && !call('Open').checkVisibility() && !call('Panel').checkVisibility(),
      `analysis should not be available at step ${step}`);
    await click(el('abReplayNext'));
  }
  check(Number(el('abReplaySeek').value) === eligible && !call('Panel').checkVisibility(), 'arrived at hero decision');
  await click(call('Open'));
  const price = call('Price').innerText;
  check(call('Panel').checkVisibility() && call('Price').checkVisibility() &&
    [/\b30(?:\.0+)?\s*BB/i, /\b10(?:\.0+)?\s*BB/i, /\b40(?:\.0+)?\s*BB/i, /\b25(?:\.0+)?\s*%/].every(re => re.test(price)), `wrong price: ${price}`);
  const input = call('Range'), result = call('Result');
  const edit = text => { input.value = text; input.dispatchEvent(new Event('input', {bubbles:true})); };
  edit('QQ'); await click(call('Run'));
  check(result.checkVisibility() && /100(?:\.0+)?\s*%/.test(result.innerText) && /\b30(?:\.0+)?\s*BB/i.test(result.innerText), `winning range: ${result.innerText}`);
  edit('AA:37.5'); check(!result.textContent.trim(), 'editing must clear the old EV'); await click(call('Run'));
  check(/-10(?:\.0+)?\s*BB/i.test(result.innerText), `losing range: ${result.innerText}`);
  await click(call('Random'));
  check(input.value.trim() && input.value !== 'AA:37.5' && !result.textContent.trim(), 'random range must replace input and invalidate EV');
  await click(call('Run')); check(/EV/i.test(result.innerText), `random range is not usable: ${result.innerText}`);
  await click(el('abReplayPrev'));
  check(!call('Panel').checkVisibility() && !call('Open').checkVisibility(), 'stepping back to opponent bet must close analysis');
  await click(el('abReplayNext')); await click(call('Open'));
  check(!result.textContent.trim(), 'revisited decision should not reuse a result');
  await click(el('abReplayNext'));
  check(!call('Panel').checkVisibility() && !call('Open').checkVisibility(), 'settlement must close analysis');
  check(consumed === window.mockRequests.length, 'analyzing a saved decision should not make requests');
}

async function exerciseOpenRanges() {
  const el = id => document.getElementById(id);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const select = (id, value) => {
    el(id).value = value;
    check(el(id).value === value, `${id} missing ${value}`);
    el(id).dispatchEvent(new Event('change', { bubbles:true }));
  };
  const optionsOf = id => Array.from(el(id).options, o => o.value);
  const six = ['utg','hj','co','btn','sb','bb'], nine = ['utg','utg1','mp','lj', ...six.slice(1)], hu = ['btn','bb'];
  const modes = { '6max-100bb':six, '6max-50bb':six, '6max-25bb':six, '9max-100bb':nine,
    'mtt-25bb':six, 'mtt-15bb':six, 'hu-100bb':hu, 'hu-25bb':hu };
  const snapshot = () => Object.keys(state.range).sort().join(',');
  const pure = label => check(Object.values(state.range).every(action => action === 'raise'), `${label}: expected only pure raises`);
  const modesInUI = optionsOf('gameTypeSel');
  check(modesInUI.slice().sort().join() === Object.keys(modes).sort().join(), `game modes: ${modesInUI}`);
  for (const mode of modesInUI) {
    select('gameTypeSel', mode);
    const seats = optionsOf('positionSel');
    check(seats.join() === modes[mode].join(), `${mode}: unexpected position options ${seats}`);
    select('situationSel', 'open');
    const widths = {};
    for (const [i, seat] of seats.entries()) {
      const label = `${mode}/${seat}`;
      select('positionSel', seat);
      el('applySuggestedBtn').click();
      pure(label);
      const chart = OPEN_RANGES[mode];
      check(chart && Object.hasOwn(chart, seat), `${label}: chart entry missing`);
      const expected = parseRangeString(chart[seat]);
      check([...expected.values()].every(p => p === 100) && snapshot() === [...expected.keys()].sort().join(','),
        `${label}: matrix does not match the pure opening chart`);
      if (seat === 'bb') {
        const feedback = el('aiFeedback').innerText;
        check(!snapshot() && /(?:无|没有|不能|不适用|不存在|no\b).*?(?:RFI|首加|首个加注|开池)|RFI.*?(?:不适用|不存在)/i.test(feedback),
          `${label}: BB should clear the preceding range and explain no RFI: ${feedback}`);
        continue;
      }
      check(['AA','KK','AKs'].every(h => state.range[h] === 'raise') && !('72o' in state.range), `${label}: premium/trash hands`);
      const combos = Object.keys(state.range).reduce((n, h) => n + (h.length === 2 ? 6 : h.endsWith('s') ? 4 : 12), 0);
      if (seat === 'utg' && ['6max-100bb','6max-25bb'].includes(mode)) {
        for (const hand of ['55','76s']) check((hand in state.range) === (mode === '6max-100bb'), `${label}: ${hand}`);
      }
      widths[seat] = combos;
      if (seat === 'sb') {
        check(combos > widths.utg && combos < widths.btn, `${label}: expected wider than UTG but tighter than BTN, got ${combos}`);
      } else if (i > 0) {
        check(combos > widths[seats[i - 1]], `${label}: ${combos} combos, not wider than ${seats[i - 1]}`);
      }
      if (mode === '6max-100bb') {
        const recommended = snapshot(), preset = document.querySelector(`button[data-preset="${seat}"]`);
        const pct = preset.textContent.match(/(\d+(?:\.\d+)?)\s*%/);
        check(pct && Number(pct[1]) === Number((100 * combos / 1326).toFixed(pct[1].split('.')[1]?.length || 0)),
          `${label}: label ${preset.textContent} does not represent ${combos}/1326`);
        el('clearBtn').click();
        preset.click(); pure(`${label} preset`);
        check(snapshot() === recommended, `${label}: factory preset differs from recommendation`);
      }
    }
  }
}

async function exerciseNaturalLanguageRfi() {
  const el = id => document.getElementById(id);
  // HU has no UTG+1; NL must rebuild the position selector before choosing the seat.
  el('gameTypeSel').value = 'hu-25bb'; el('gameTypeSel').dispatchEvent(new Event('change'));
  el('situationSel').value = 'vs3bet';
  for (const [text, mode, seat] of [['9人 UTG+1 RFI','9max-100bb','utg1'], ['MTT 15BB HJ 开池','mtt-15bb','hj'], ['HU 25BB 小盲开池','hu-25bb','btn']]) {
    el('clearBtn').click(); el('nlInput').value = text; el('nlAnalyzeBtn').click();
    const expected = [...parseRangeString(OPEN_RANGES[mode][seat]).keys()].sort();
    if (el('gameTypeSel').value !== mode || el('positionSel').value !== seat || el('situationSel').value !== 'open' ||
        !expected.length || Object.keys(state.range).sort().join() !== expected.join() || !Object.values(state.range).every(a => a === 'raise') || window.mockRequests.length) {
      throw Error(`expected ${mode}/${seat} opening chart for ${text}`);
    }
  }
}

async function exerciseMixedPreset({key, raw}) {
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const preset = document.querySelector('[data-preset="utg"]');
  preset.click();
  check(Object.keys(state.range).sort().join() === 'AA,KQs' && Object.values(state.range).every(action => action === 'raise'),
    `legacy preset should project 50% up and 25% out: ${JSON.stringify(state.range)}`);
  check(localStorage.getItem(key) === raw && !window.presetWrites, 'loading a legacy preset must not write it back');
  const label = preset.textContent.match(/(\d+(?:\.\d+)?)\s*%/);
  check(label && Number(label[1]) === Number((10 / 1326 * 100).toFixed(label[1].split('.')[1]?.length || 0)),
    `legacy label must reflect 10 pure combos: ${preset.textContent}`);

  // Save a genuinely mixed matrix, not the already-projected result of loading the preset.
  setRangeFromString('KQs:50, AA, 72o:25', 'raise');
  check(state.range.KQs === 'raise:50' && state.range.AA === 'raise' && state.range['72o'] === 'raise:25',
    'general range input must retain its original weights');
  document.querySelector('[data-save-preset="utg"]').click();
  const saved = JSON.parse(localStorage.getItem(key)).utg;
  const parsed = parseRangeString(saved);
  check(!saved.includes(':') && [...parsed.keys()].sort().join() === 'AA,KQs' && [...parsed.values()].every(p => p === 100),
    `explicit save must persist only pure opens: ${saved}`);
  setRangeFromString('AA:49', 'raise');
  document.querySelector('[data-save-preset="utg"]').click();
  preset.click();
  check(!Object.keys(state.range).length && /\s0(?:\.0)?%$/.test(preset.textContent), 'empty custom chart must not revert to the factory chart');
}

const options = { skip: !process.env.CHROME_BIN && '设置 CHROME_BIN 为本机 Chrome 可执行文件路径', timeout:30000 };
async function runExercise(t, scenario, browserArgs = [], fixture = null, beforeApp = null) {
  const html = await readFile(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8');
  // Install before production scripts so an eager initialization request cannot escape the assertion.
  const page = html.replace('<head>', `<head><meta name="battle-chatgpt-status" content="offline"><script>
    window.mockRequests = [];
    window.fetch = (path, init) => new Promise(resolve => window.mockRequests.push({ path, init, resolve }));
    ${beforeApp ? `(${beforeApp})(${JSON.stringify(fixture)});` : ''}
  </script>`)
    .replace('</body>', '<script src="/test.js"></script></body>');
  const server = createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(page); }
    if (req.url === '/test.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      return res.end(`(${scenario})(${JSON.stringify(fixture)}).then(() => 'passed', e => e.stack).then(message => {
        const report = document.createElement('output'); report.id = 'test-result'; report.textContent = message;
        document.body.replaceChildren(report);
      });`);
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const profile = await mkdtemp(join(tmpdir(), 'poker-stats-'));
  t.after(() => rm(profile, { recursive:true, force:true, maxRetries:3 }));
  const { stdout } = await promisify(execFile)(process.env.CHROME_BIN, ['--headless', '--disable-gpu', '--no-first-run',
    ...browserArgs, `--user-data-dir=${profile}`, '--virtual-time-budget=5000', '--dump-dom', `http://127.0.0.1:${server.address().port}/`], { timeout:22000, maxBuffer:4 << 20 });
  assert.equal(stdout.match(/<output id="test-result">([\s\S]*?)<\/output>/)?.[1], 'passed');
}

test('范围合并与替换各刷新一次，并保留旧版公共牌阻断判断', options, t => runExercise(t, async () => {
  state.range = {KK:'call'};
  let paints = 0;
  const paint = refresh;
  refresh = () => { paints++; paint(); };
  if (applyRange('AA:50') !== 1 || state.range.KK !== 'call' || state.range.AA !== 'raise:50') throw Error('merge');
  if (setRangeFromString('AKs:25','call') !== 1 || JSON.stringify(state.range) !== '{"AKs":"call:25"}') throw Error('replace');
  if (setRangeFromString('') !== 0 || Object.keys(state.range).length || paints !== 3) throw Error('empty replace or refresh');
  for (const [board, blocked] of [[[],false],[['Ah'],true],[['Kd'],true],[['As','Kh'],false]]) {
    if (isBlockedByBoard('A','h','K','d',board) !== blocked) throw Error('board conflict');
  }
}));

test('RFI：各桌型的位置、纯开池范围和预设标签', options, t => runExercise(t, exerciseOpenRanges));
test('RFI：离线自然语言跨桌型应用同一开池范围', options, t => runExercise(t, exerciseNaturalLanguageRfi));
test('RFI：旧混合预设只读投影，显式保存纯范围，一般输入保留权重', options, t =>
  runExercise(t, exerciseMixedPreset, [], { key:'poker_range_presets_v1', raw:JSON.stringify({utg:'KQs:50,AA,72o:25'}) }, ({key, raw}) => {
    localStorage.setItem(key, raw);
    window.presetWrites = 0;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(k, v) {
      if (this === localStorage && k === key) window.presetWrites++;
      return set.call(this, k, v);
    };
  }));

test('河牌跟注：从行动前快照定价，处理再加注、短码与非单挑决策', options, t => {
  const changedCards = riverHand(); changedCards.seats.find(s => s.pos === 'sb').holeCards = ['Ac','Ah'];
  Object.assign(changedCards, { payouts:{sb:40}, winners:['sb'], net:-20 });
  return runExercise(t, exerciseRiverPrices, [], {
    call:riverHand(), fold:riverHand({river:[['sb','bet',10], ['bb','fold']]}), changedCards,
    raise:riverHand({river:[['sb','bet',10], ['bb','raise',30], ['sb','fold']]}),
    reraise:riverHand({river:[['sb','bet',5], ['bb','raise',15], ['sb','raise',35], ['bb','call',20]]}),
    short:riverHand({heroStack:17, river:[['sb','bet',50], ['bb','call',7]]}),
    multi:riverHand({multiway:true, river:[['sb','bet',10], ['bb','fold'], ['btn','fold']]}),
    checked:riverHand({river:[['sb','check'], ['bb','check']]})
  });
});
test('河牌跟注：按未阻挡组合的权重计算胜、平、负及 EV', options, t =>
  runExercise(t, exerciseRiverEquity, [], riverHand()));
test('河牌跟注：从已保存牌局逐步打开验算，输入、随机范围和换步清除旧结果', options, t =>
  runExercise(t, exerciseRiverReplay, [], riverHand()));

test('场景训练：题目重试、连续盲答后统一对照、退出确认及错题本隔离', options, t => runExercise(t, exerciseScenarioDrill));
test('决策错题本：收藏、独立盲练、作答后对照、忽略过期响应和确认移除', options, t => runExercise(t, exerciseNotebook));
test('我的数据：按需请求、周期切换、样本分母、空状态和重试', options, t => runExercise(t, exercise));
test('指标机会：范围、游标续页与重试、只读复盘和返回明细', options, t =>
  runExercise(t, exerciseOpportunities, ['--window-size=500,850']));
