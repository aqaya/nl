import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
let chromium;
for (const pkg of [process.env.PLAYWRIGHT_CORE, 'playwright-core'].filter(Boolean)) {
  try { ({chromium} = require(pkg)); break; } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
}

describe('范围构建 · Chrome / 同源模型服务替身', {skip: !chromium && 'Install playwright-core or set PLAYWRIGHT_CORE'}, () => {
  let browser, page, server, errors, posts, reply;
  const path = '/poker-range-analyzer.html', focus = '<img src=x onerror=alert(1)> 分配过牌防守', comment = '<b>保留弱牌过牌</b>';
  const question = {seed:2, board:['As','Kd','7c','6d'], focus};
  before(async () => {
    const html = await readFile(new URL('.' + path, import.meta.url));
    server = createServer(async (req,res) => {
      if (req.method === 'GET' && req.url === path) return res.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html);
      if (req.method !== 'POST' || !/^\/api\/range-builder\/(question|review)$/.test(req.url)) return res.writeHead(404).end();
      let raw = ''; for await (const chunk of req) raw += chunk;
      const post = {kind:req.url.split('/').pop(), data:JSON.parse(raw)}; posts.push(post);
      const [code,data] = reply(post); res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(data));
    });
    await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
    browser = await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});
  });
  after(async () => { await browser?.close(); if (server?.listening) await new Promise(ok => server.close(ok)); });
  beforeEach(async () => {
    errors = []; posts = []; reply = ({kind}) => [200,kind === 'question' ? question : {comment}];
    page = await browser.newPage({viewport:{width:1366,height:900}}); page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(5000); await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
    await page.getByRole('tab',{name:'工具箱',exact:true}).click();
    assert.ok(await page.locator('#tool-knowledge.active').isVisible());
    await page.getByRole('group',{name:'范围与复盘'}).getByRole('button',{name:'范围构建'}).click();
    assert.ok(await page.locator('#tool-showdown + #tool-builder.active').isVisible());
  });
  afterEach(async () => { await page?.close(); assert.deepEqual(errors,[]); });
  const click = id => page.click('#rb'+id), text = id => page.innerText('#rb'+id);
  const select = (id,value) => page.selectOption('#rb'+id,value);
  const cell = key => page.locator(`#rbGrid [data-key="${key}"]`);
  const choose = id => page.click(`#rbActions [data-action="${id}"]`);
  const count = () => page.locator('#rbCount');
  const status = t => page.locator('#rbStatus').filter({hasText:t}).waitFor();
  async function turn() {
    await select('Seats','9'); await select('Depth','300'); await select('Hero','bb');
    assert.ok(!(await page.locator('#rbKind option').allTextContents()).includes('RFI'));
    await select('Street','turn'); await select('Kind','srp'); await click('Question'); await status('模型出题完成');
    assert.deepEqual(posts[0].data.config,{seats:9,depth:300,hero:'bb',street:'turn',kind:'srp'});
    assert.equal(await page.locator('#rbFocus img').count(),0); assert.ok((await text('Focus')).includes(focus));
  }
  it('离线出题、切换配置、批量表达式及单格载入，未完成不能点评', async () => {
    await click('Local'); assert.equal(posts.length,0); assert.match(await text('Node'),/本地示例.*BTN/);
    assert.equal(await page.locator('#rbTable > div').count(),3); assert.equal(await page.locator('#rbBoard button').count(),0);
    assert.equal(await page.innerText('#rbTable .rb-folded'),'UTG、HJ、CO 已弃牌');
    assert.match(await text('Line'),/UTG、HJ、CO 弃牌 → BTN 待行动/);
    await select('Hero','utg'); await click('Local');
    assert.equal(await page.locator('#rbTable > div').count(),6); assert.equal(await page.locator('#rbTable .rb-folded').count(),0);
    assert.equal(await page.locator('#rbGrid button').count(),169); await click('Review'); await status('尚有未分配');
    await page.fill('#rbExpr','22+, AKs, AQo'); await click('Edit'); await choose('fold'); await click('Apply');
    assert.match(await text('Stats'),/已分配 94 组/); assert.equal(posts.length,0);
    await page.click('#rbGrid [data-key="AA"]'); assert.equal(await count().inputValue(),'0'); assert.ok(await count().isDisabled());
    await click('Clear'); assert.match(await text('Stats'),/已分配 88 组/);
    await select('Hero','bb'); assert.ok(await page.locator('#rbScene').isHidden());
    await select('Kind','5bet'); await click('Local'); assert.match(await text('Line'),/加注至.*加注至.*加注至.*BB 待行动/);
  });
  it('牌力排名：按最佳五张区分同一手牌的不同花色，公共牌不入组合，按视图筛选入围手牌', async () => {
    await click('Local'); assert.ok(await page.isHidden('#rbRanks'));
    const board = ['Qs','Js','Ts','Qh','2d'];
    reply = () => [200,{seed:0,board,focus:'比较成牌'}];
    await select('Hero','bb'); await select('Street','river'); await select('Kind','srp');
    await click('Question'); await status('模型出题完成');
    const list = page.locator('#rbRankList'), group = name => list.locator(`details[data-category="${name}"]`);
    assert.equal(await text('RankCount'),'1081 组');
    assert.deepEqual(await list.locator('summary strong').allTextContents(),['同花顺','四条','葫芦','同花','顺子','三条','两对','一对']);
    await list.locator('details').evaluateAll(ds => ds.forEach(d => d.open = true));
    await page.waitForFunction(() => document.querySelectorAll('#rbRankList .rb-pair').length === 1081);
    const pairs = await list.locator('.rb-pair').allTextContents();
    assert.equal(new Set(pairs).size,1081);
    assert.ok(!pairs.some(pair => /Q♠|J♠|T♠|Q♥|2♦/.test(pair)));
    assert.deepEqual(await group('同花顺').locator('.rb-pair').allTextContents(),['A♠K♠','K♠9♠','9♠8♠']);
    assert.deepEqual(await group('四条').locator('.rb-pair').allTextContents(),['Q♦Q♣']);
    assert.equal(await group('顺子').locator('.rb-holes').filter({hasText:'AKs'}).locator('.rb-pair').count(),3);
    assert.match(await group('三条').innerText(),/AQs/); assert.match(await group('两对').innerText(),/AA/);
    await click('RankFilter'); assert.equal(await text('RankCount'),'381 组');
    await select('View','entry'); assert.equal(await text('RankCount'),'444 组');
    await click('RankFilter'); assert.equal(await text('RankCount'),'1081 组');
    await page.click('#rbBoard [data-card="Qh"]'); await page.click('#rbDeck [data-card="5h"]'); await click('Confirm');
    assert.equal(await group('四条').count(),0); assert.equal(await group('高牌').count(),1);
    assert.equal(posts.length,1);
  });
  it('街初和节点统一绿底，满频显示全部组合数，取整为零的手牌灰底不可选', async () => {
    const background = b => b.evaluate(el => getComputedStyle(el).backgroundColor);
    await click('Local');
    const green = await background(cell('AKo'));
    assert.equal(await cell('AKo').innerText(),'AKo\n12');
    assert.equal(await cell('AKs').innerText(),'AKs\n4');
    assert.equal(await cell('AA').innerText(),'AA\n6');
    await turn();
    const absent = cell('QJs');
    assert.ok(await absent.isDisabled());
    assert.notEqual(await background(absent),green);
    assert.equal(await absent.innerText(),'QJs');
    for (const view of ['weight','entry']) {
      await select('View',view);
      assert.equal(await background(cell('AA')),green);
      assert.equal(await background(cell('AKo')),green);
      assert.equal(await cell('AA').innerText(),'AA\n1');
      assert.equal(await cell('AKo').innerText(),'AKo\n7');
    }
  });
  it('四个单选策略、整数组合与剩余弃牌，重新选牌可修改和分组覆盖', async () => {
    await select('Kind','3bet'); await click('Local');
    const modal = page.locator('#rbStrategy');
    assert.ok(await modal.isHidden());
    assert.equal(await page.locator('#rbPresets label').count(),4);
    await page.fill('#rbPresets [data-action=raise]','7.5');
    await cell('AKo').click(); assert.ok(await modal.isVisible());
    assert.match(await text('StrategyTitle'),/AKo/);
    assert.deepEqual(await page.locator('#rbActions button').allTextContents(),['弃牌','跟注','加注至 7.5 BB','全下']);
    await choose('raise'); assert.equal(await page.inputValue('#rbTo'),'7.5');
    await count().fill('5'); await modal.getByRole('button',{name:'取消'}).click();
    assert.equal(await cell('AKo').innerText(),'AKo\n12'); assert.match(await text('Stats'),/已分配 0 组/);
    assert.equal(await page.locator('#rbEditor input').count(),2);
    await cell('AKo').click(); assert.ok(await page.isDisabled('#rbApply')); await choose('call'); assert.equal(await count().inputValue(),'12');
    for (const invalid of ['','-1','2.5','13']) {
      await count().fill(invalid); await click('Apply'); assert.match(await text('Feedback'),/整数/);
      assert.equal(await cell('AKo').innerText(),'AKo\n12');
    }
    await count().fill('5'); await click('Apply');
    assert.equal(await cell('AKo').innerText(),'AKo\n5/12');
    assert.match(await text('Stats'),/跟注：5 组\n弃牌：7 组/);
    await click('Multi'); await cell('AA').click(); await cell('KK').click(); assert.ok(await modal.isHidden()); await click('Edit'); await choose('raise');
    await page.fill('#rbTo','7'); await count().fill('4'); await click('Apply');
    await cell('AA').click(); await cell('KK').click();
    assert.equal(await page.inputValue('#rbTo'),'7'); assert.equal(await count().inputValue(),'4');
    await cell('AKo').click(); assert.match(await text('Detail'),/已有策略不同/); assert.ok(await page.isDisabled('#rbApply'));
    await cell('AA').click(); await cell('KK').click(); await click('Edit'); assert.equal(await count().inputValue(),'5');
    await choose('allin'); await count().fill('6'); await click('Apply');
    assert.match(await cell('AKo').getAttribute('title'),/全下 6 组/); assert.equal(await cell('KK').innerText(),'KK\n4/6');
    await click('Multi'); await cell('AKo').click(); await count().fill('0'); await click('Apply');
    assert.equal(await cell('AKo').innerText(),'AKo\n0/12'); assert.match(await cell('AKo').getAttribute('title'),/弃牌 12 组/);
    await page.fill('#rbExpr','not-a-hand'); assert.ok(await page.isDisabled('#rbApply'));
    await click('Random'); assert.equal(await page.locator('#rbGrid [aria-pressed=true]').count(),1);
    await click('All'); assert.equal(await page.locator('#rbGrid [aria-pressed=true]').count(),169);
  });
  it('BTN 4bet 使用范围分析开池表；单选拖拽覆盖路径，取消和越界不写入，单击仍弹窗', async () => {
    await click('Local');
    const size = page.locator('#rbPresets input[data-action=raise]');
    assert.equal(await size.inputValue(),'2.5'); assert.ok(!await size.isEditable());
    await select('Kind','4bet'); await click('Local');
    assert.match(await text('Line'),/BTN 加注至 2.5 BB/);
    assert.match(await text('Stats'),/节点共 606 组/);
    assert.equal(await cell('K8o').innerText(),'K8o\n12');
    for (const key of ['J2o','92s']) assert.ok(await cell(key).isDisabled());
    const preset = id => page.locator(`#rbPresets input[value="${id}"]`);
    const move = async k => {
      const b = await cell(k).boundingBox(); await page.mouse.move(b.x+b.width/2,b.y+b.height/2);
    };
    const stroke = async (a,b,cancel=false) => {
      await page.locator('#rbGrid').scrollIntoViewIfNeeded();
      await move(a); await page.mouse.down(); await move(b);
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up(); assert.ok(await page.locator('#rbStrategy').isHidden());
    };
    await preset('call').check(); await stroke('AA','AJs');
    for (const k of ['AA','AKs','AQs','AJs']) assert.match(await cell(k).getAttribute('title'),/跟注 [46] 组/);
    assert.match(await text('Stats'),/已分配 18 组/);
    await preset('fold').check(); assert.ok(!await preset('call').isChecked());
    await stroke('AA','AKs',true); assert.match(await text('Stats'),/跟注：18 组/);
    await stroke('AA','AKs'); assert.match(await text('Stats'),/弃牌：10 组/);
    await size.fill('1'); await stroke('AA','AKs'); assert.match(await text('PaintStatus'),/尺度须在/);
    assert.match(await text('Stats'),/弃牌：10 组/);
    await size.fill('25'); await stroke('AKs','AJs'); assert.match(await text('Stats'),/加注至 25 BB：12 组/);
    await preset('allin').check(); await stroke('A2o','J2o');
    assert.match(await cell('A2o').getAttribute('title'),/全下 12 组/);
    assert.match(await cell('J2o').getAttribute('title'),/未分配/);
    await cell('AA').click(); assert.ok(await page.locator('#rbStrategy').isVisible());
  });
  it('全部分配后右侧逐行动汇总，合并不同加注额并计入自动弃牌，清除后隐藏', async () => {
    await select('Kind','4bet'); await click('Local');
    const totals = () => page.locator('#rbPresets [data-total]:visible').allTextContents();
    assert.deepEqual(await totals(),[]);
    await click('All'); await click('Edit'); await choose('fold'); await click('Apply');
    assert.match(await text('Stats'),/全部手牌已分配，可请求点评/);
    assert.deepEqual(await totals(),['共 606 组','共 0 组','共 0 组','共 0 组']);
    for (const [key,action,n,size] of [['AA','raise',3,25],['AKs','raise',4,30],['AKo','call',5],['KK','allin',6]]) {
      await cell(key).click(); await choose(action); await count().fill(String(n));
      if (size) await page.fill('#rbTo',String(size));
      await click('Apply');
    }
    assert.deepEqual(await totals(),['共 588 组','共 5 组','共 7 组','共 6 组']);
    assert.match(await text('Stats'),/加注至 25 BB：3 组/); assert.match(await text('Stats'),/加注至 30 BB：4 组/);
    await cell('AA').click(); await click('Clear'); assert.deepEqual(await totals(),[]);
    assert.equal(posts.length,0);
  });
  it('翻后过牌应对、尺度校验、点评失败重试与草稿保护', async () => {
    await turn(); assert.equal(await page.locator('#rbTable > div').count(),2);
    assert.equal(await page.innerText('#rbTable .rb-folded'),'UTG、UTG+1、MP、LJ、HJ、BTN、SB 已弃牌');
    assert.match(await text('Line'),/UTG、UTG\+1、MP、LJ、HJ 弃牌 → CO 加注至 .*? → BTN、SB 弃牌 → BB 跟注至/);
    assert.match(await text('Table'),/BB · 英雄行动/); assert.match(await text('Line'),/翻前：.*\n翻牌：.*\n转牌：BB 待行动/);
    await click('All'); await select('View','entry'); assert.equal(await page.locator('#rbGrid button:disabled').count(),169);
    assert.ok(await page.isDisabled('#rbClear')); await select('View','weight');
    await click('Edit'); await choose('check-raise'); await page.fill('#rbTo','1'); await click('Apply');
    assert.match(await text('Feedback'),/尺度须在/); assert.match(await text('Stats'),/已分配 0 组/);
    await click('HalfPot'); assert.equal(await page.inputValue('#rbTo'),'20.7');
    await click('Apply'); assert.match(await text('Stats'),/全部手牌已分配/);
    await cell('AKo').click(); assert.equal(await count().inputValue(),'7'); await count().fill('3'); await click('Apply');
    assert.match(await text('Conditional'),/对手下注 6.9 BB.*\n过牌后加注至 20.7 BB：.*\n过牌后弃牌：4 组/);
    const total = Number((await text('Stats')).match(/节点共 (\d+) 组/)[1]);
    assert.equal(await page.innerText('#rbPresets [data-total="check-fold"]'),'共 4 组');
    assert.equal(await page.innerText('#rbPresets [data-total="check-raise"]'),`共 ${total-4} 组`);
    assert.match(await cell('AKo').evaluate(b => getComputedStyle(b).backgroundImage),/linear-gradient/);
    reply = () => [429,{error:'模拟配额限制',retry:'new'}]; await click('Review'); await status('配额限制');
    assert.equal(await count().inputValue(),'3'); assert.match(await text('Stats'),/全部手牌已分配/);
    reply = () => [200,{comment}]; await click('Review'); await status('点评已更新');
    assert.equal(await text('Comment'),comment); assert.equal(await page.locator('#rbComment b').count(),0);
    assert.notEqual(posts[1].data.requestId,posts[2].data.requestId); assert.deepEqual({...posts[1].data,requestId:posts[2].data.requestId},posts[2].data); assert.equal(posts[1].kind,'review'); assert.deepEqual(posts[1].data.board,question.board);
    const parts = posts[1].data.allocation.AKo;
    assert.deepEqual(parts,[{action:'check-raise',count:3,to:20.7},{action:'check-fold',count:4}]);
    await cell('AKo').click(); await count().fill('2'); await page.keyboard.press('Escape'); assert.equal(posts.length,3);
    reply = () => [200,{...question,board:['As','As','7c','6d']}]; await click('Question'); await status('当前作答保留');
    assert.equal(await text('Comment'),comment); await cell('AKo').click(); assert.equal(await count().inputValue(),'3');
    await click('Clear'); assert.equal(await text('Comment'),''); assert.match(await text('Stats'),/请为每个有效格/);
  });
  it('一个弹窗连续选牌，取消保留草稿，确认才作废分配且沿用行动线', async () => {
    await turn(); await click('All'); await click('Edit'); await choose('check-call'); await click('Apply'); await click('Review'); await status('点评已更新');
    const board = page.locator('#rbBoard button'), preview = page.locator('#rbPreview button'), original = await board.allTextContents(), line = await text('Line');
    await cell('AKo').click(); await count().fill('4'); await click('Apply'); await click('Review'); await status('点评已更新');
    const colors = list => list.evaluateAll(buttons => buttons.map(b=>getComputedStyle(b).color));
    const black='rgb(20, 24, 26)', red='rgb(164, 21, 42)';
    assert.deepEqual(await colors(board),[black,red,black,red]);
    await board.first().click(); assert.equal(await preview.count(),4); assert.equal(await page.locator('#rbDeck button').count(),52);
    assert.deepEqual(await colors(preview),[black,red,black,red]);
    assert.deepEqual(await colors(page.locator('#rbDeck button')),[black,red,red,black].flatMap(c=>Array(13).fill(c)));
    await page.click('#rbDeck [data-card="2h"]'); assert.equal(await preview.nth(1).getAttribute('aria-pressed'),'true');
    assert.ok(await page.locator('#rbDeck [data-card="2h"]').isDisabled()); await page.click('#rbDeck [data-card="3d"]');
    await click('Redraw'); assert.equal(new Set((await preview.allTextContents()).map(s => s.split('：')[1])).size,4);
    await page.locator('#rbPicker').getByRole('button',{name:'取消'}).click(); assert.deepEqual(await board.allTextContents(),original);
    assert.equal(await count().inputValue(),'4'); assert.equal(await text('Comment'),comment);
    await board.first().click(); await click('Confirm'); assert.equal(await count().inputValue(),'4');
    await board.first().click(); await page.click('#rbDeck [data-card="2h"]'); await page.click('#rbDeck [data-card="3d"]'); await click('Confirm');
    assert.deepEqual(await board.allTextContents(),['2♥','3♦',...original.slice(2)]); assert.equal(await text('Line'),line);
    assert.deepEqual(await colors(board),[red,red,black,red]);
    assert.equal(await text('Comment'),''); assert.match(await text('Stats'),/已分配 0 组/); assert.equal(posts.length,3);
  });
});
