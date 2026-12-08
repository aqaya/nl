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
  const panel = byId('abStatsPanel'), period = byId('abStatsPeriod'), refresh = byId('abStatsRefresh');
  const status = byId('abStatsStatus'), results = byId('abStatsResults'), rows = byId('abStatsRows');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(r => setTimeout(r, 0));
  const calls = [];
  window.fetch = (path, init) => new Promise(resolve => calls.push({ path, init, resolve }));
  const reply = (i, items, code = 200) => {
    const { init, resolve } = calls[i];
    resolve({ ok:code === 200, status:code, json:async () => ({ ...JSON.parse(init.body), rows:items }) });
  };
  const select = value => { period.value = value; period.dispatchEvent(new Event('change')); };
  byId('arenaTab').click();
  await tick();
  check(!calls.length && !panel.open, 'opening the arena must not request statistics');
  panel.querySelector('summary').click();
  await tick();
  check(refresh.disabled && status.textContent.includes('正在读取') && results.hidden, 'initial loading');
  check(byId('abStatsZone').textContent.includes(zone), 'browser time zone');
  select('week');
  const sample = { hands:3, net:-0.5, bb100:-16.6667, vpip:{ hits:1, opportunities:2, pct:50 },
    pfr:{ hits:0, opportunities:2, pct:0 }, threeBet:{ hits:0, opportunities:0, pct:null } };
  const textOnly = '2026-W01<img src=x>';
  reply(1, [{ ...sample, period:textOnly }, { ...sample, period:'2026-W02' }]);
  await tick();
  check(!results.hidden && !refresh.disabled && rows.rows.length === 2, 'data rows visible');
  const cells = Array.from(rows.rows[0].cells, cell => cell.textContent);
  check(JSON.stringify(cells) === JSON.stringify(['2026-W02', '3', '-0.5', '-16.67', '50% (1/2)', '0% (0/2)', '— (0/0)']), 'sorted cells: ' + cells);
  check(rows.rows[1].cells[0].textContent === textOnly && !rows.querySelector('img'), 'labels must remain text');
  reply(0, []);
  await tick();
  check(!results.hidden && rows.rows.length === 2, 'stale day response replaced week results');
  select('month'); reply(2, []); await tick();
  check(results.hidden && !rows.rows.length && status.textContent.includes('暂无'), 'empty state');
  select('year'); reply(3, [], 503); await tick();
  check(results.hidden && status.textContent.includes('MySQL') && !refresh.disabled, 'MySQL unavailable');
  refresh.click(); reply(4, [{ ...sample, period:'2026' }]); await tick();
  check(!results.hidden && rows.rows.length === 1, 'retry after unavailable');
  check(JSON.stringify(calls.map(c => JSON.parse(c.init.body).period)) === JSON.stringify(['day','week','month','year','year']), 'one request per user action');
  for (const { path, init } of calls) check(path === '/api/history/stats' && init.method === 'POST' &&
    init.mode === 'same-origin' && init.redirect === 'error' && JSON.parse(init.body).timeZone === zone, 'local aggregate endpoint only');
}

test('我的数据：按需请求、周期切换、样本分母、空状态和重试', {
  skip: !process.env.CHROME_BIN && '设置 CHROME_BIN 为本机 Chrome 可执行文件路径', timeout:30000,
}, async t => {
  const html = await readFile(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8');
  const page = html.replace('<head>', '<head><meta name="battle-chatgpt-status" content="offline">')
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
