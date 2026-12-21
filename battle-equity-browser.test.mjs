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

describe('desktop equity calculators', { skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE' }, () => {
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
    await page.getByRole('tab', { name: '工具箱', exact: true }).click();
  });
  afterEach(async () => { await page?.close(); });

  const openRange = () => page.locator('.tools-section').getByRole('button', { name: /范围胜率/ }).click();
  async function calculate(board, villain = 'Kh Kd') {
    await openRange();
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

  const openExact = () => page.locator('.tools-tabs [data-tool="showdown"]').click();
  const slots = () => page.locator('#tool-showdown .exact-slots button');
  const preview = () => page.locator('#exactPreview button');
  const picker = () => page.getByRole('dialog', { name: /^选择/ });
  const done = () => picker().getByRole('button', { name: '完成', exact: true }).click();
  const clear = () => picker().getByRole('button', { name: '清空该位' }).click();
  const choice = card => page.locator(`#exactDeck button[data-card="${card}"]`);
  const exactRun = () => page.getByRole('button', { name: '计算精确胜率' });
  async function pickDeal(board) {
    await openExact();
    await slots().first().click();
    for (const card of ('As Ad Kh Kd ' + board).split(' ')) await choice(card).click();
    await done();
  }
  async function exactResult() {
    await exactRun().click();
    const result = page.locator('#exactResult').filter({ hasText: '精确枚举' });
    return result.innerText();
  }

  it('opens a standard panel and edits all nine slots in one wrapping, mobile-friendly picker', async () => {
    await page.setViewportSize({ width: 390, height: 780 });
    await openExact();
    assert.equal(await page.getByRole('button', { name: '双手牌胜率精算', exact: true }).count(), 1);
    assert.equal(await page.locator('.tools-tabs [data-tool="equity"] + [data-tool="showdown"].active').count(), 1);
    assert.ok(await page.locator('#tool-equity + #tool-showdown.active').isVisible());
    assert.ok(await page.locator('#tool-showdown').evaluate(d => d.scrollWidth <= d.clientWidth));
    assert.equal(await slots().count(), 9);
    assert.ok(await exactRun().isDisabled());
    await slots().last().click();
    assert.ok(await picker().evaluate(d => d.scrollWidth <= d.clientWidth));
    assert.equal(await preview().count(), 9);
    assert.deepEqual(await page.locator('#exactDeck button').evaluateAll(nodes => nodes.map(b => b.dataset.card)),
      [...'shdc'].flatMap(s => [...'AKQJT98765432'].map(r => r + s)));
    await choice('As').click();
    assert.match(await preview().last().innerText(), /公共牌5.*A♠/);
    assert.equal(await preview().first().getAttribute('aria-pressed'), 'true');
    assert.ok(await choice('As').isDisabled());
    await preview().nth(1).click();
    for (const card of 'Kh Kd 2s 3h 7d 9c Ts'.split(' ')) await choice(card).click();
    assert.equal(await preview().first().getAttribute('aria-pressed'), 'true'); // skip occupied river
    await choice('Ad').click();
    assert.equal(await preview().first().getAttribute('aria-pressed'), 'true'); // full: stay here
    assert.ok(await choice('Ad').isEnabled());
    assert.equal(await choice('Ad').getAttribute('aria-pressed'), 'true');
    await preview().last().click();
    await choice('Ks').click();
    assert.equal(await choice('Ks').getAttribute('aria-pressed'), 'true');
    assert.ok(await choice('As').isEnabled());
    assert.deepEqual(await slots().allTextContents(), Array(9).fill('＋'));
    await done();
    assert.ok(await picker().isHidden());
    assert.deepEqual(await slots().allTextContents(), ['A♦', 'K♥', 'K♦', '2♠', '3♥', '7♦', '9♣', 'T♠', 'K♠']);
    const red='rgb(164, 21, 42)', black='rgb(20, 24, 26)';
    assert.deepEqual(await slots().evaluateAll(btns=>btns.slice(4).map(b=>getComputedStyle(b).color)),[red,red,black,black,black]);
  });
  it('enumerates all 44 rivers, reports wins and equity for both players, and clears stale results', async () => {
    await pickDeal(turn);
    const result = await exactResult();
    assert.match(result, /精确枚举 44 种/);
    assert.match(result, /己方胜率 95\.5%（42\/44） · 对手胜率 4\.5%（2\/44）/);
    assert.match(result, /平局率 0\.0%（0\/44）/);
    assert.match(result, /己方权益 95\.5% · 对手权益 4\.5%/);
    const original = await slots().allTextContents();
    for (const exit of ['取消', 'Escape']) {
      await slots().nth(2).click();
      await choice('Qs').click();
      await choice('Kh').click(); // reuse the freed card in the river slot
      if (exit === 'Escape') await page.keyboard.press('Escape');
      else await picker().getByRole('button', { name: exit }).click();
      assert.ok(await slots().nth(2).evaluate(b => b === document.activeElement));
      assert.deepEqual(await slots().allTextContents(), original);
      assert.equal(await page.locator('#exactResult').innerText(), result);
    }
    await slots().nth(2).click();
    await clear();
    assert.equal(await preview().nth(2).getAttribute('aria-pressed'), 'true');
    await choice('Kh').click(); // restored original deal: no invalidation on Done
    await done();
    await openRange();
    await openExact();
    assert.equal(await page.locator('#exactResult').innerText(), result);
    await slots().nth(2).click();
    await clear();
    assert.equal(await page.locator('#exactResult').innerText(), result);
    await done();
    assert.ok(await exactRun().isDisabled());
    assert.equal(await page.locator('#exactResult').innerText(), '');
    await slots().nth(1).click();
    assert.ok(await choice('Kh').isEnabled());
  });
  it('enumerates 990 unordered turn-river pairs only after three board cards are set', async () => {
    await pickDeal('2s 3h');
    assert.ok(await exactRun().isDisabled());
    await slots().nth(6).click();
    await choice('7d').click();
    await done();
    assert.match(await exactResult(), /精确枚举 990 种/);
  });
  it('splits equity when both players play the completed board', async () => {
    await pickDeal('2s 3s 4s 5s 6s');
    const result = await exactResult();
    assert.match(result, /精确枚举 1 种/);
    assert.match(result, /己方胜率 0\.0%（0\/1） · 对手胜率 0\.0%（0\/1）/);
    assert.match(result, /平局率 100\.0%（1\/1）/);
    assert.match(result, /己方权益 50\.0% · 对手权益 50\.0%/);
  });
  it('randomizes each group without touching the other slots or retaining an old result', async () => {
    await pickDeal(turn);
    for (const [name, start, size] of [['随机己方底牌', 0, 2], ['随机对手底牌', 2, 2],
      ['随机 5 张公共牌', 4, 5], ['随机 3 张公共牌', 4, 3], ['随机 4 张公共牌', 4, 4]]) {
      const before = await slots().allTextContents();
      const result = await exactResult();
      await page.getByRole('button', { name, exact: true }).click();
      const after = await slots().allTextContents();
      const used = after.filter(text => text !== '＋');
      assert.equal(new Set(used).size, used.length);
      assert.deepEqual(after.slice(0, start), before.slice(0, start));
      const end = start === 4 ? 9 : start + 2;
      assert.deepEqual(after.slice(end), before.slice(end));
      assert.ok(after.slice(start, start + size).every(text => text !== '＋'));
      assert.ok(after.slice(start + size, end).every(text => text === '＋'));
      const changed = after.some((card, i) => card !== before[i]);
      assert.equal(await page.locator('#exactResult').innerText(), changed ? '' : result);
    }
  });
  it('simulates rather than enumerating even when both hole hands and the turn are explicit', async () => {
    assert.match(await calculate(turn), /有效采样 100 次/);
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
    await openRange();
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
