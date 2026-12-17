import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({ chromium } = require(pkg)); break; } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
}

describe('desktop range equity calculator', { skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE' }, () => {
  let server, browser, page;
  const path = '/poker-range-analyzer.html';
  const metrics = ['#eqEquity', '#eqWins', '#eqTies', '#eqLosses'];
  const turn = '2s 3h 7d 9c';

  before(async () => {
    const html = await readFile(new URL('.' + path, import.meta.url));
    server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== path) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
  });
  after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise(ok => server.close(ok));
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
    await page.getByRole('tab', { name: '范围分析' }).click();
    await page.locator('.tools-section').getByRole('button', { name: /范围胜率/ }).click();
  });
  afterEach(async () => { await page?.close(); });

  async function calculate(board, villain = 'Kh Kd') {
    await page.fill('#eqHero', 'As Ad');
    await page.fill('#eqVillain', villain);
    await page.fill('#eqBoard', board);
    await page.fill('#eqSamples', '100'); // Distinguish sample size from number of legal runouts.
    const formula = page.locator('#eqFormula');
    const initial = await formula.innerText();
    await page.click('#eqRun');
    await page.waitForFunction(start => {
      const text = document.querySelector('#eqFormula').innerText.trim();
      return text && text !== start && !/(模拟|计算|枚举)中/.test(text);
    }, initial, { timeout: 5000 });
    return formula.innerText();
  }
  const percentages = () => Promise.all(metrics.map(selector => page.locator(selector).innerText()));

  it('enumerates all 44 rivers, with 42 wins and two losses', async () => {
    const formula = await calculate(turn);
    assert.match(formula, /精确枚举\s*44\s*种/);
    assert.match(formula, /\b42\s*\/\s*0\s*\/\s*2\b/);
    assert.deepEqual(await percentages(), ['95.5%', '95.5%', '0.0%', '4.5%']);
  });
  it('counts 990 unordered turn-river pairs from the flop', async () => {
    assert.match(await calculate('2s 3h 7d'), /精确枚举\s*990\s*种/);
  });
  it('splits the pot when both players play the completed board', async () => {
    assert.match(await calculate('2s 3s 4s 5s 6s'), /精确枚举\s*1\s*种/);
    assert.deepEqual(await percentages(), ['50.0%', '0.0%', '100.0%', '0.0%']);
  });
  it('reports a duplicate between a hand and the board without percentages', async () => {
    assert.match(await calculate('As 3h 7d 9c'), /重复|冲突/);
    assert.deepEqual(await percentages(), ['—', '—', '—', '—']);
  });
  it('rejects invalid ranks and trailing junk instead of treating them as real cards', async () => {
    assert.match(await calculate('Xs 3h 7d 9c'), /格式错误/);
    assert.deepEqual(await percentages(), ['—', '—', '—', '—']);
  });
  it('uses the requested simulation sample size for QQ+', async () => {
    const formula = await calculate(turn, 'QQ+');
    assert.doesNotMatch(formula, /精确枚举/);
    assert.match(formula, /(?:采样|模拟)[^\d]*100\s*次/);
    for (const value of await percentages()) assert.match(value, /^\d+(?:\.\d+)?%$/);
  });
  it('random hole cards exclude both the opposing hand and the board', async () => {
    const draw = async () => {
      // Replay the same random stream so an ignored exclusion cannot pass by luck.
      await page.evaluate(() => {
        let state = 47;
        Math.random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
      });
      await page.click('[data-rand="hand"][data-target="eqHero"]');
      const cards = (await page.inputValue('#eqHero')).trim().split(/\s+/);
      assert.equal(cards.length, 2);
      for (const card of cards) assert.match(card, /^[2-9TJQKA][shdc]$/);
      assert.notEqual(cards[0], cards[1]);
      return cards;
    };
    await page.fill('#eqVillain', '');
    const blocked = await draw();
    for (const field of ['#eqVillain', '#eqBoard']) {
      // Use a legal flop when the blocked pair goes on the board.
      const extra = ['2s', '3h', '4d'].find(card => !blocked.includes(card));
      const known = field === '#eqBoard' ? [...blocked, extra] : blocked;
      await page.fill(field, known.join(' '));
      for (const card of await draw()) assert.ok(!known.includes(card), `${card} is already in ${field}`);
      await page.fill(field, '');
    }
  });
});
