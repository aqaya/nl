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
    for (const name of ['analysis', 'arena', 'stats']) {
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
  const reentered = await request(() => key('End'), 'year'); active('stats', true);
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

test('我的数据：按需请求、周期切换、样本分母、空状态和重试', {
  skip: !process.env.CHROME_BIN && '设置 CHROME_BIN 为本机 Chrome 可执行文件路径', timeout:30000,
}, async t => {
  const html = await readFile(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8');
  // Install before production scripts so an eager initialization request cannot escape the assertion.
  const page = html.replace('<head>', `<head><meta name="battle-chatgpt-status" content="offline"><script>
    window.mockRequests = [];
    window.fetch = (path, init) => new Promise(resolve => window.mockRequests.push({ path, init, resolve }));
  </script>`)
    .replace('</body>', '<script src="/test.js"></script></body>');
  const server = createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(page); }
    if (req.url === '/test.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      return res.end(`(${exercise})().then(() => 'passed', e => e.stack).then(message => {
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
    `--user-data-dir=${profile}`, '--virtual-time-budget=5000', '--dump-dom', `http://127.0.0.1:${server.address().port}/`], { timeout:22000, maxBuffer:4 << 20 });
  assert.equal(stdout.match(/<output id="test-result">([\s\S]*?)<\/output>/)?.[1], 'passed');
});
