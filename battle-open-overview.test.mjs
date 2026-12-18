import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({ chromium } = require(pkg)); break; } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
}
const options = { skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE', timeout: 60000 };
const seats = { 6: ['utg', 'hj', 'co', 'btn', 'sb'], 9: ['utg', 'utg1', 'mp', 'lj', 'hj', 'co', 'btn', 'sb'] };
const ranks = [...'AKQJT98765432'];
const hands = ranks.flatMap((r, i) => ranks.map((s, j) => i === j ? r + r : i < j ? r + s + 's' : s + r + 'o')).sort();

async function setup(t, viewport) {
  const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(5000);
  await page.route(/^https?:/, route => route.abort());
  await page.goto(new URL('./poker-range-analyzer.html', import.meta.url).href);
  const opener = page.locator('.tools-section button#openRfiOverview');
  const dialog = page.locator('dialog#rfiOverview');
  return { page, opener, dialog, table: dialog.locator('select#rfiSeats'), depth: dialog.locator('select#rfiDepth'),
    cards: dialog.locator('#rfiCharts article[data-seat]') };
}

function editorSnapshot(page) {
  return page.evaluate(() => ({
    settings: ['gameTypeSel', 'positionSel', 'situationSel'].map(id => document.getElementById(id).value),
    range: { ...state.range },
    grid: Array.from(document.querySelectorAll('#rangeGrid .cell'), c => [c.dataset.key, c.className]),
    combos: document.querySelector('#totalCombos').textContent,
  }));
}

async function checkCharts(cards, positions, baseline, label) {
  const rows = await cards.evaluateAll(articles => articles.map(a => ({
    seat: a.dataset.seat, header: a.querySelector('header')?.innerText ?? '',
    hands: Array.from(a.querySelectorAll('.rfi-hand'), c => c.innerText.trim()).sort(),
    open: Array.from(a.querySelectorAll('.rfi-hand.is-open'), c => c.innerText.trim()).sort(),
  })));
  assert.deepEqual(rows.map(r => r.seat), positions, `${label}: RFI positions in order, excluding BB`);
  for (const r of rows) {
    const where = `${label} ${r.seat}`;
    assert.deepEqual(r.hands, hands, `${where}: each of the 169 hands appears once`);
    assert.ok(r.open.length > 0 && r.open.length < hands.length, `${where}: open and fold hands`);
    if (baseline) assert.deepEqual(r.open, baseline[r.seat], `${where}: OPEN_RANGES`);
    const combos = r.open.reduce((n, h) => n + (h.length === 2 ? 6 : h.endsWith('s') ? 4 : 12), 0);
    assert.equal(r.header.match(/\b(\d+)\s*\/\s*1,?326\b/)?.[1], String(combos), `${where}: ${r.header}`);
    assert.equal(r.header.match(/\b(\d+\.\d)\s*%/)?.[1], (100 * combos / 1326).toFixed(1), `${where}: ${r.header}`);
  }
  return rows.map(r => r.open);
}

async function checkDesktopFit(dialog, label) {
  const problem = await dialog.evaluate(d => {
    const rect = d.getBoundingClientRect();
    if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) return 'dialog outside viewport';
    if (d.scrollHeight > d.clientHeight + 1 || d.scrollWidth > d.clientWidth + 1) return 'dialog overflows';
    // IntersectionObserver accounts for clipping by intermediate chart containers as well as the viewport.
    return new Promise(resolve => {
      const elements = d.querySelectorAll('select, article[data-seat], article header, .rfi-hand');
      let remaining = elements.length;
      const observer = new IntersectionObserver(entries => {
        for (const { target, boundingClientRect: r, intersectionRect: visible } of entries) {
          if (!target.checkVisibility({ visibilityProperty: true }) || !r.width || !r.height || target.scrollWidth > target.clientWidth + 1 ||
              visible.width < r.width - 1 || visible.height < r.height - 1 || r.left < rect.left - 1 ||
              r.right > rect.right + 1 || r.top < rect.top - 1 || r.bottom > rect.bottom + 1) {
            observer.disconnect(); return resolve(`${target.tagName} ${target.textContent.slice(0, 15)} clipped`);
          }
          observer.unobserve(target);
          if (!--remaining) { observer.disconnect(); resolve(null); }
        }
      });
      for (const el of elements) observer.observe(el);
    });
  });
  assert.equal(problem, null, `${label}: ${problem}`);
}

for (const viewport of [{ width: 1280, height: 720 }, { width: 1024, height: 650 }]) {
  test(`RFI overview: all six charts fit ${viewport.width}x${viewport.height} without changing the editor`, options, async t => {
    const { page, opener, dialog, table, depth, cards } = await setup(t, viewport);
    // Capture the existing editor's canonical 100 BB ranges before opening the overview.
    const expected = await page.evaluate(() => Object.fromEntries([6, 9].map(n => [n, Object.fromEntries(
      Object.entries(OPEN_RANGES[`${n}max-100bb`]).map(([seat, range]) => [seat, parseRangeStringLegacy(range).sort()])
    )])));
    await page.selectOption('#gameTypeSel', '6max-50bb');
    await page.selectOption('#positionSel', 'co');
    await page.selectOption('#situationSel', 'vs3bet');
    await page.locator('#rangeGrid [data-key="72o"]').click();
    const before = await editorSnapshot(page);
    assert.equal(await dialog.isVisible(), false);
    await page.getByRole('tab', { name: '工具箱', exact: true }).click();
    await opener.click();
    await dialog.waitFor({ state: 'visible' });
    for (const [select, values] of [[table, ['6', '9']], [depth, ['100', '150', '200']]]) {
      assert.deepEqual(await select.locator('option').evaluateAll(opts => opts.map(o => o.value).sort()), values);
    }
    const explanation = (await dialog.innerText()).replace(/\d+\s*BB\b/gi, ''); // ignore stack-depth labels
    assert.match(explanation, /(?:\bBB\b|大盲)[^。\n]{0,80}(?:弃牌|全弃|收池|开池|RFI|walk)/i, 'visible explanation for BB');
    for (const n of [6, 9]) {
      await table.selectOption(String(n));
      const signatures = new Set();
      for (const bb of [100, 150, 200]) {
        await depth.selectOption(String(bb));
        const label = `${n}-max ${bb} BB`;
        signatures.add(JSON.stringify(await checkCharts(cards, seats[n], bb === 100 && expected[n], label)));
        await checkDesktopFit(dialog, label);
        assert.deepEqual(await editorSnapshot(page), before, `${label}: editor unchanged`);
      }
      assert.equal(signatures.size, 3, `${n}-max: each depth changes actual hand membership`);
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await editorSnapshot(page), before, 'closing must not apply the chart');
  });
}

test('RFI overview stays usable when an open desktop window is narrowed', options, async t => {
  const { page, opener, dialog, table, depth, cards } = await setup(t, { width: 1280, height: 720 });
  await page.getByRole('tab', { name: '工具箱', exact: true }).click();
  await opener.click();
  await page.setViewportSize({ width: 390, height: 650 });
  await table.click({ trial: true });
  await table.selectOption('9');
  await depth.click({ trial: true });
  await depth.selectOption('200');
  await checkCharts(cards, seats[9], null, 'narrow 9-max 200 BB');
  // Scrolling is allowed here, but the last hand must actually be reachable, not merely present in the DOM.
  const last = cards.last().locator('.rfi-hand').last();
  await last.scrollIntoViewIfNeeded();
  assert.ok(await last.evaluate(el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.width > 0 && r.height > 0 && !!hit && el.closest('article').contains(hit);
  }), 'last SB cell reachable after narrowing');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await opener.click();
  await dialog.waitFor({ state: 'visible' });
});
