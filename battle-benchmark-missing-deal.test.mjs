import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({chromium} = require(pkg)); break; } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
}
const options = {skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE', timeout:60000};
// This origin is entirely virtual: no persistent Chrome profile, listening service or DB.
const origin = 'http://127.0.0.1:18787';
async function fixture(t, count) {
  const browser = await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers:'block'});
  const html = (await readFile(new URL('./poker-range-analyzer.html', import.meta.url), 'utf8'))
    .replace('<head>', '<head><meta name="benchmark-archive" content="true">');
  const records = [];
  let offline = true;
  await context.route('**/*', route => {
    const r = route.request();
    if (r.url() === origin+'/' && r.method() === 'GET') return route.fulfill({contentType:'text/html; charset=utf-8', body:html});
    if (r.url() === origin+'/api/benchmark/archive' && r.method() === 'POST') {
      const row = r.postDataJSON();
      if (offline && row.kind === 'pause') return route.fulfill({status:503, json:{saved:false}});
      records.push(row);
      return route.fulfill({json:{saved:true}});
    }
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(origin+'/');
  // Request 10 fails after the first block, one more settlement, and one confirmed fold.
  await page.evaluate(async n => {
    bmRequest = async () => {
      if (bmRun.requests === 10) throw Error('fixture pause');
      return {action:'fold', amount:0};
    };
    const seats = [0,1,2].map(i => ({name:'P'+i, provider:'openai', model:'test-'+i, endpoint:location.origin+'/unused'}));
    await bmStart(seats, n, 1);
  }, count);
  const {before, deals} = await page.evaluate(() => ({before:bmReadCheckpoint(), deals:bmDeals}));
  assert.deepEqual([before.block, before.requests, before.partial.filter(Boolean).length, before.inProgress[1].length], [1,10,1,1]);
  assert.deepEqual(before.scores.map(s => s.hands), [3,3,3]);
  assert.deepEqual(before.outbox.map(r => [r.kind,r.seq]), [['pause',10]]);
  assert.deepEqual(records.map(r => [r.kind,r.seq]), [['start',0],['hand',1],['hand',2],['hand',3],['hand',4]]);
  offline = false;
  return {page, records, before, deals};
}

const scenarios = [
  {name:'刷新后整份缓存丢失：跳过半副，下一副重新完整换位', cache:'missing', count:3, discard:true},
  {name:'当前副牌损坏：跳过半副，仍使用缓存中的下一副原牌', cache:'bad-deck', count:3, discard:true},
  {name:'计划已移位：不能把下一副当成原牌', cache:'shifted', count:3, discard:true},
  {name:'最后一副缓存 JSON 损坏：不请求模型，直接完成', cache:'bad-json', count:2, discard:true},
  {name:'刷新后原牌完好：从未确认行动恢复', cache:'valid', count:2, discard:false},
  {name:'同页缓存丢失但内存原牌仍在：不作废、不重发', cache:'memory', count:2, discard:false},
];
for (const {name, cache, count, discard} of scenarios) test(name, options, async t => {
  const {page, records, before, deals} = await fixture(t, count);
  await page.evaluate(mode => {
    const key = bmDealsKey(bmRun.id);
    if (mode === 'missing' || mode === 'memory') localStorage.removeItem(key);
    if (mode === 'bad-json') localStorage.setItem(key, '{');
    if (mode === 'shifted') localStorage.setItem(key, JSON.stringify(bmDeals.slice(1)));
    if (mode === 'bad-deck') {
      const schedule = JSON.parse(localStorage.getItem(key));
      schedule[bmRun.block].deck[0] = schedule[bmRun.block].deck[1]; // valid length but not a deck
      localStorage.setItem(key, JSON.stringify(schedule));
    }
  }, cache);
  if (cache === 'memory') {
    assert.deepEqual(await page.evaluate(() => bmDeals), deals);
    assert.equal(await page.evaluate(() => localStorage.getItem(bmDealsKey(bmRun.id))), null);
  } else {
    await page.reload();
    assert.equal(await page.evaluate(() => bmPhase), 'paused');
  }

  const {calls, run, phase, firstScores, resumedDeal} = await page.evaluate(async () => {
    const calls = [];
    let firstScores, resumedDeal;
    bmRequest = async (_, obs) => {
      firstScores ??= structuredClone(bmRun.scores);
      resumedDeal ??= structuredClone(bmDeals[bmRun.block]);
      calls.push([bmRun.requests, bmRun.block, obs.history.length]);
      return {action:'fold', amount:0};
    };
    await bmResume(bmRun.configs, 1);
    return {calls, firstScores, resumedDeal, run:bmReadCheckpoint(), phase:bmPhase};
  });
  const depths = !discard ? [1,0,1] : count === 2 ? [] : [0,1,0,1,0,1];
  assert.deepEqual(calls, depths.map((depth,i) => [before.requests+i+1, discard ? 2 : 1, depth]));
  if (calls.length) assert.deepEqual(firstScores, before.scores);
  const blocks = count - Number(discard);
  assert.deepEqual([phase,run.finished,run.id,run.block,run.requests], ['finished',true,before.id,count,10+depths.length]);
  assert.deepEqual(run.partial, []);
  assert.deepEqual(run.inProgress, {});
  assert.deepEqual(run.outbox, []);
  assert.deepEqual(run.discarded ?? [], discard ? [2] : []);
  assert.deepEqual(run.scores.map(s => s.hands), Array(3).fill(3*blocks));
  if (!calls.length) assert.deepEqual(run.scores, before.scores);

  assert.deepEqual(records.filter(r => r.kind === 'pause'), before.outbox, 'replay the unacknowledged record unchanged');
  assert.deepEqual([...new Set(records.map(r => r.runId))], [before.id]);
  const hands = records.filter(r => r.kind === 'hand');
  const seqs = !discard ? [1,2,3,4,5,6] : count === 2 ? [1,2,3,4] : [1,2,3,4,7,8,9];
  assert.deepEqual(hands.map(r => r.seq), seqs);
  for (const {seq, detail:h} of hands) {
    assert.deepEqual([h.block,h.rotation], [Math.floor((seq-1)/3)+1,(seq-1)%3+1]);
  }
  if (calls.length) {
    const played = hands.slice(-3).map(r => r.detail);
    const seats = played[0].seats;
    for (const [i,h] of played.entries()) {
      assert.deepEqual(h.seats.map(s => [s.pos,s.holeCards]), seats.map(s => [s.pos,s.holeCards]));
      assert.deepEqual(h.seats.map(s => s.participant), seats.map((_,j) => seats[(j+i)%3].participant));
    }
    if (!['missing','shifted'].includes(cache)) assert.deepEqual(resumedDeal, deals[played[0].block-1], 'reuse the entire original deal');
    const {deck,order} = resumedDeal;
    assert.deepEqual(deck.slice().sort(), deals[0].deck.slice().sort());
    assert.deepEqual(order.slice().sort(), [0,1,2]);
    assert.deepEqual(seats.map(s => s.participant), order);
    assert.deepEqual(seats.map(s => s.holeCards), [0,1,2].map(i => [deck.at(-1-i),deck.at(-4-i)]));
    const resumedActions = hands.slice(4).flatMap(r => r.detail.actions);
    assert.deepEqual(resumedActions.map(a => a.decisionBy.request),
      [...(!discard ? [9] : []), ...calls.map(([request]) => request)]);
  }
  const finishes = records.filter(r => r.kind === 'finish');
  assert.equal(finishes.length, 1);
  const [{seq,detail}] = finishes;
  assert.deepEqual([seq,detail.status,detail.blocks,detail.requests], [0,'completed',blocks,run.requests]);
  assert.deepEqual(detail.discarded, discard ? [2] : undefined);
  assert.deepEqual(detail.scores.map(s => [s.hands,s.liveHands,s.net,s.liveNet]), run.scores.map(s => [s.hands,s.hands,s.net,s.net]));

  const n = records.length;
  await page.reload();
  await page.locator('#benchmarkTab').click();
  assert.equal(await page.evaluate(() => bmPhase), 'finished');
  assert.deepEqual(await page.evaluate(() => bmReadCheckpoint()), run, 'finished checkpoint must not advance again');
  const resume = page.locator('#bmResumeBtn');
  assert.ok(!await resume.isVisible() || await resume.isDisabled());
  assert.equal(records.length, n);
});

test('修复计划写入后断点保存失败：不调用模型，刷新后从下一副继续且只作废一次', options, async t => {
  const {page, before} = await fixture(t, 3);
  await page.evaluate(() => localStorage.removeItem(bmDealsKey(bmRun.id)));
  await page.reload();
  await page.locator('#benchmarkTab').click();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === bmCheckpointKey) throw new DOMException('无法保存断点', 'QuotaExceededError');
      return write.call(this, key, value);
    };
    window.calls = 0;
    bmRequest = async () => { calls++; return {action:'fold',amount:0}; };
  });
  await page.locator('#bmResumeBtn').click();
  await page.waitForFunction(() => bmError.textContent.includes('无法保存断点'));
  const plan = await page.evaluate(() => bmStoredDeals(bmRun));
  assert.equal(plan[1], null);
  assert.deepEqual(await page.evaluate(() => [calls, bmRun, bmReadCheckpoint()]), [0,before,before]);
  await page.reload();
  await page.locator('#benchmarkTab').click();
  await page.evaluate(() => { bmRequest = async () => ({action:'fold',amount:0}); });
  await page.locator('#bmResumeBtn').click();
  await page.waitForFunction(() => bmPhase === 'finished');
  assert.deepEqual(await page.evaluate(() => [bmRun.discarded,bmRun.requests,bmDeals[2]]), [[2],16,plan[2]]);
  assert.match(await page.locator('#bmProgress').innerText(), /已完成区块 2 \/ 3.*缺牌作废：第 2 副/);
});
