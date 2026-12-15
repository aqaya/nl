// No model, server, credentials, or database is required. Point PLAYWRIGHT_CORE at a local install if needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({chromium} = require(pkg)); break; } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
}
const options = {skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE', timeout:60000};
const html = new URL('./poker-range-analyzer.html', import.meta.url);
const url = 'http://127.0.0.1:8787/poker-range-analyzer.html';
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const beforeAnswer = '尚未完成时不可见的答案';
const six = ['utg','hj','co','btn','sb','bb'], nine = ['utg','utg1','mp','lj','hj','co','btn','sb','bb'];
function fixture(id, phase = 'hero', version = 1, full = false) {
  const hero = full ? 'utg1' : 'btn', villain = 'bb';
  const history = [{pos:hero, street:'preflop', action:'raise', amount:3},{pos:villain, street:'flop', action:'bet', amount:4}];
  if (full && version >= 2) history.push({pos:hero, street:'flop', action:'raise', amount:12.5});
  if (full && version >= 3) history.push({pos:villain, street:'flop', action:'fold', amount:0});
  return {id, phase, version, hero, villain, pot:full && version >= 2 ? 28.5 : 16, street:'flop', heroCards:['As','Kh'], board:['2s','4d','Qh'],
    seats:(full ? nine : six).map(pos => ({pos, stack:pos === hero ? 92 : 90, paid:pos === hero ? 0 : 2, folded:![hero,villain].includes(pos)})),
    actions:history,
    legal:{actions:['fold','call','raise','allin'], call:4, min:8, max:92},
    result: phase === 'done' ? '牌局结束' : beforeAnswer, feedback:phase === 'done' ? '关注对手的下注尺度。' : beforeAnswer,
    villainCards:['PRIVATE-CARDS'], privateReason:'PRIVATE-STRATEGY'};
}
async function browser(t, file = false) {
  const instance = await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});
  t.after(() => instance.close());
  const page = await instance.newPage({viewport:{width:1280,height:900}}); page.setDefaultTimeout(5000);
  const errors = []; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  const calls = [], queue = [], source = await readFile(html, 'utf8');
  await page.route(/^https?:/, async route => {
    const r = route.request(), path = new URL(r.url()).pathname;
    if (r.url() === url) return route.fulfill({contentType:'text/html; charset=utf-8', body:source});
    if (!path.startsWith('/api/exercise/')) return route.abort(); // Never contact a real service.
    const body = r.postDataJSON(), op = path.split('/').pop(); calls.push({op, body, method:r.method()});
    if (!queue.length) { errors.push('Unexpected request: ' + path); return route.abort(); }
    const stub = queue.shift();
    if (stub.wait) await stub.wait;
    if (stub.drop) return route.abort('connectionreset');
    return route.fulfill({status:stub.status ?? 200,json:typeof stub.data === 'function' ? stub.data(body) : stub.data});
  });
  await page.goto(file ? html.href : url);
  const tab = page.getByRole('tab', {name:'AI 专项练习',exact:true});
  await page.locator('#analysisTab').focus(); await page.keyboard.press('End');
  assert.equal(await tab.getAttribute('aria-selected'), 'true'); assert.equal(await tab.evaluate(n => n === document.activeElement), true);
  assert.deepEqual(calls, []);
  return {page, tab, calls, queue, sel:id => page.locator('#ex'+id), ready:phase => page.locator('#exStatus').filter({hasText:phase}).waitFor()};
}

test('exercise: nine-seat play, legal controls, one-step opponents, review and next question', options, async t => {
  const {page, tab, calls, queue, sel, ready} = await browser(t);
  const preview = page.locator('#exSeats .ex-seat'); assert.equal(await preview.count(),6);
  await sel('Count').selectOption('9'); assert.equal(await preview.count(),9);
  await sel('Hero').selectOption('utg1'); await sel('Villain').selectOption('bb');
  assert.ok(await sel('Villain').locator('option[value="utg1"]').evaluate(o => o.disabled));
  await sel('Type').selectOption('squeeze'); await sel('Street').selectOption('flop'); await sel('Stack').selectOption('200'); await sel('Mode').selectOption('play');
  let release; queue.push({wait:new Promise(r => release=r), data:b => fixture(b.id,'hero',1,true)});
  await sel('Start').focus(); await page.keyboard.press('Enter'); await ready('正在出题');
  // Controls stay blocked even if a second submit event is dispatched.
  await sel('Form').evaluate(f => f.requestSubmit()); assert.ok(await sel('Start').isDisabled());
  release(); await ready('轮到你'); assert.equal(calls.length,1);
  const start = calls[0]; assert.equal(start.method,'POST'); assert.equal(start.op,'start'); assert.match(start.body.id,uuid); assert.match(start.body.requestId,uuid);
  assert.deepEqual(start.body.config,{seats:9,pot:'squeeze',hero:'utg1',villain:'bb',street:'flop',stack:200,mode:'play'});
  assert.match(await sel('Seats').innerText(), /UTG1 · 我/); assert.equal(await page.locator('#exSeats .folded').count(),7);
  assert.deepEqual(await page.locator('.ex-seat.hero .ex-card').allTextContents(), ['A♠','K♥']);
  assert.equal(await page.locator('#exSeats .ex-seat:not(.hero) .ex-card').count(),0);
  assert.deepEqual(await sel('Board').locator('.ex-card.red').allTextContents(),['4♦','Q♥']);
  assert.match(await sel('History').innerText(),/翻牌前 · UTG1 · 加注到 3BB/);
  assert.doesNotMatch(await page.locator('#exercisePage').textContent(), /尚未完成时不可见的答案|PRIVATE-/);
  assert.deepEqual(await sel('Actions').getByRole('button').allTextContents(),['弃牌','跟注 4 BB','加注','全下']);
  const raise = sel('Actions').getByRole('button',{name:'加注'});
  await sel('Amount').fill('7'); await raise.click(); assert.equal(calls.length,1);
  await sel('Amount').fill('12.5'); queue.push({data:b => fixture(b.id,'opponent',2,true)});
  await raise.focus(); await page.keyboard.press('Space'); await ready('等待对手');
  assert.deepEqual(calls[1],{op:'act',method:'POST',body:{id:start.body.id,version:1,requestId:calls[1].body.requestId,action:'raise',amount:12.5}});
  assert.match(calls[1].body.requestId,uuid); assert.equal(await sel('Actions').getByRole('button').count(),0);
  await page.locator('#analysisTab').click(); await tab.click(); assert.equal(calls.length,2);
  queue.push({data:b => fixture(b.id,'review',3,true)}); await sel('Next').click(); await ready('等待复盘');
  assert.match(await sel('History').innerText(), /BB · 弃牌/); assert.match(await sel('Pot').innerText(), /28\.5 BB/);
  assert.equal(calls[2].op,'next'); assert.equal(calls[2].body.version,2); assert.doesNotMatch(await page.locator('#exercisePage').innerText(),new RegExp(beforeAnswer));
  queue.push({data:b => fixture(b.id,'done',4,true)}); await sel('Next').click(); await ready('本题已完成');
  assert.equal(calls[3].body.version,3); assert.equal(await sel('Feedback').innerText(),'关注对手的下注尺度。'); assert.equal(await sel('Result').innerText(),'牌局结束');
  for (const width of [1280,360,320]) {
    await page.setViewportSize({width,height:800});
    const layout = await page.locator('.ex-layout').evaluate(n => {
      const seats = [...n.querySelectorAll('.ex-seat')].map(s => s.getBoundingClientRect());
      const overlap = seats.some((a,i) => seats.slice(i+1).some(b => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
      return {overflow:n.scrollWidth > n.clientWidth, columns:getComputedStyle(n).gridTemplateColumns.split(' ').length, overlap};
    });
    assert.deepEqual(layout,{overflow:false,columns:width > 800 ? 2 : 1,overlap:false},`layout at ${width}px`);
  }
  queue.push({data:b => fixture(b.id,'hero',1,true)}); await sel('Start').click(); await ready('轮到你');
  assert.deepEqual(calls[4].body.config,start.body.config); assert.notEqual(calls[4].body.id,start.body.id);
  assert.equal(new Set(calls.map(c => c.body.requestId)).size,5); assert.ok(!(await sel('Feedback').innerText()).includes('关注'));
});

test('exercise: single decision, lost response across reload, stale view sync, quota and invalid configs', options, async t => {
  const {page, calls, queue, sel, tab, ready} = await browser(t);
  queue.push({status:422,data:{error:'所选位置不能构成这种底池'}}); await sel('Start').click(); await sel('Error').filter({hasText:'不能构成'}).waitFor();
  assert.ok(await sel('Start').isEnabled());
  queue.push({status:429,data:{error:'请稍后再试'}}); await sel('Start').click(); await sel('Error').filter({hasText:'额度'}).waitFor();
  queue.push({drop:true}); await sel('Start').click(); await sel('Retry').waitFor(); assert.ok(await sel('Start').isDisabled());
  const original = calls.at(-1); assert.equal(original.body.config.seats,6); assert.equal(original.body.config.mode,'single');
  await page.reload(); await tab.click(); assert.equal(calls.length,3); assert.ok(await sel('Retry').isVisible());
  queue.push({data:b => fixture(b.id)}); await sel('Retry').click(); await ready('轮到你'); assert.deepEqual(calls.at(-1),original);
  assert.equal(await page.locator('#exSeats .ex-seat').count(),6);
  queue.push({status:409,data:{message:'版本过期'}}); await sel('Actions').getByRole('button',{name:'弃牌'}).click(); await ready('请同步');
  assert.ok(await sel('Actions').getByRole('button',{name:'弃牌'}).isDisabled());
  queue.push({data:b => fixture(b.id,'hero',2)}); await sel('Get').click(); await ready('轮到你');
  assert.deepEqual(calls.at(-1),{op:'get',method:'POST',body:{id:original.body.id}});
  queue.push({drop:true}); await sel('Actions').getByRole('button',{name:'弃牌'}).click(); await sel('Retry').waitFor();
  const act = calls.at(-1); assert.equal(act.body.version,2); assert.equal(act.body.action,'fold');
  queue.push({data:b => fixture(b.id,'review',3)}); await sel('Retry').click(); await ready('等待复盘'); assert.deepEqual(calls.at(-1),act);
  queue.push({status:504,data:{}}); await sel('Next').click(); await sel('Retry').waitFor(); assert.match(await sel('Error').innerText(),/超时/);
  const next = calls.at(-1); queue.push({status:502,data:{error:'模型拒绝请求',retry:'new'}}); await sel('Retry').click(); await ready('上次操作未推进'); assert.deepEqual(calls.at(-1),next);
  queue.push({data:b => fixture(b.id,'done',4)}); await sel('Retry').click(); await ready('本题已完成');
  const fresh = calls.at(-1); assert.equal(fresh.body.id,next.body.id); assert.notEqual(fresh.body.requestId,next.body.requestId);
  const length = calls.length; await page.reload(); await tab.click(); await ready('尚未载入'); assert.equal(calls.length,length);
  queue.push({status:404,data:{}}); await sel('Get').click(); await ready('选择出题设置'); assert.ok(await sel('Start').isEnabled());
});

test('exercise: file URL is non-operational and offers a keyboard-accessible local service link', options, async t => {
  const {page, sel, calls} = await browser(t,true);
  const link = sel('Local').getByRole('link'); assert.ok(await link.isVisible()); assert.equal(await link.getAttribute('href'),'http://127.0.0.1:8787/');
  await page.keyboard.press('Tab'); assert.ok(await link.evaluate(n => document.activeElement === n));
  assert.ok(await sel('Start').isDisabled()); assert.equal(calls.length,0);
});
