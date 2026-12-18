import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({ chromium } = require(pkg)); break; } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
}
const options = { skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE', timeout: 60000 };

test('offline RFI drill: both entries, immediate restarts, scoring and wrong-hand replay', options, async t => {
  const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(5000);
  const requests = [], errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route(/^https?:/, route => { requests.push(route.request().url()); return route.abort(); });
  await page.goto(new URL('./poker-range-analyzer.html', import.meta.url).href);
  assert.deepEqual(errors, []);
  const dialog = page.locator('dialog#rfiDrill');
  const el = key => dialog.locator('#rfiDrill' + key);
  async function question(number) {
    const progress = /第 (\d+) \/ (\d+) 题/.exec(await el('Progress').innerText());
    assert.ok(progress && Number(progress[1]) === number, `expected question ${number}`);
    assert.deepEqual(await el('Choices').locator('button:visible').allInnerTexts(), ['开池', '不开池']);
    for (const key of ['Next', 'Feedback', 'Result']) assert.equal(await el(key).isVisible(), false, key);
    const seat = await el('Seat').innerText(), hand = await el('Hand').innerText();
    assert.ok(seat.trim()); assert.match(hand, /^[AKQJT2-9]{2}[so]?$/);
    return { seat, hand, total: Number(progress[2]) };
  }
  async function enter(id) {
    await page.locator(id).click();
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await el('Seats').inputValue(), '6'); assert.equal(await el('Depth').inputValue(), '100');
    assert.match(await el('Hint').innerText(), /开始新一轮/);
    await question(1);
  }
  async function answer(open) {
    await el(open ? 'Open' : 'Fold').click();
    assert.equal(await el('Choices').isVisible(), false);
    assert.ok(await el('Feedback').isVisible() && (await el('Feedback').innerText()).trim());
  }

  await page.locator('#exerciseTab').click();
  await enter('#rfiExerciseDrill');
  await answer(false); await el('Next').click(); await question(2);
  await el('Seats').selectOption('9'); await question(1);
  await answer(true); await el('Depth').selectOption('150'); await question(1);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  assert.ok(await page.locator('#courseOpen').isVisible());

  await page.getByRole('tab', { name: '工具箱', exact: true }).click();
  await page.locator('#openRfiOverview').click();
  await page.selectOption('#rfiSeats', '9'); await page.selectOption('#rfiDepth', '200');
  // Read the displayed overview as the oracle. No duplicated ranges or access to the drill's answer key.
  const chart = await page.locator('#rfiCharts article').evaluateAll(rows => Object.fromEntries(rows.map(row => [
    row.querySelector('strong').textContent, [...row.querySelectorAll('.is-open')].map(cell => cell.textContent),
  ])));
  await enter('#rfiOverviewDrill');
  await el('Seats').selectOption('9'); await el('Depth').selectOption('200');
  const { total } = await question(1);
  assert.ok(total > 1);
  const scores = new Map();
  let missed;
  for (let n = 1; n <= total; n++) {
    const { seat, hand } = await question(n), open = chart[seat].includes(hand);
    const score = scores.get(seat) || { correct: 0, total: 0 };
    score.total++; scores.set(seat, score);
    if (n === total) missed = { seat, hand, open }; else score.correct++;
    await answer(n === total ? !open : open);
    if (n < total) {
      assert.equal(await el('Result').isVisible(), false);
      await el('Next').click();
    }
  }
  assert.equal(await el('Next').isVisible(), false);
  assert.ok((await el('Feedback').innerText()).includes(missed.hand), 'final feedback is for the last hand');
  assert.equal(await el('Summary').innerText(), `本轮完成：答对 ${total - 1} 题，答错 1 题`);
  const rows = await el('Positions').locator('li').allInnerTexts();
  assert.equal(rows.length, scores.size);
  assert.ok(rows[0].startsWith(missed.seat + '：'), 'weakest position first');
  for (const [seat, { correct, total: count }] of scores) {
    assert.ok(rows.includes(`${seat}：${correct}/${count}（${Math.round(100 * correct / count)}%）`));
  }
  await el('Retry').click();
  assert.deepEqual(await question(1), { seat: missed.seat, hand: missed.hand, total: 1 });
  assert.match(await el('Progress').innerText(), /错题重练/);
  await answer(missed.open);
  assert.equal(await el('Summary').innerText(), '本轮完成：答对 1 题，答错 0 题');
  assert.equal(await el('Next').isVisible(), false); assert.equal(await el('Retry').isVisible(), false);
  await el('New').click();
  assert.equal((await question(1)).total, total);
  assert.doesNotMatch(await el('Progress').innerText(), /错题重练/);
  assert.equal(await el('Seats').inputValue(), '9'); assert.equal(await el('Depth').inputValue(), '200');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await page.locator('#rfiOverview').isVisible());
  assert.deepEqual(errors, []); assert.deepEqual(requests, [], 'no external requests or service calls');
});
