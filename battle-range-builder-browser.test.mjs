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
    await page.getByRole('tab',{name:'工具箱',exact:true}).click(); await page.locator('.tools-tabs [data-tool="showdown"] + [data-tool="builder"]').click();
    assert.ok(await page.locator('#tool-showdown + #tool-builder.active').isVisible());
  });
  afterEach(async () => { await page?.close(); assert.deepEqual(errors,[]); });
  const click = id => page.click('#rb'+id), text = id => page.innerText('#rb'+id);
  const select = (id,value) => page.selectOption('#rb'+id,value);
  const rows = () => page.locator('#rbMix .rb-mix-row');
  const status = t => page.locator('#rbStatus').filter({hasText:t}).waitFor();
  async function turn() {
    await select('Seats','9'); await select('Depth','300'); await select('Hero','bb');
    assert.ok(!(await page.locator('#rbKind option').allTextContents()).includes('RFI'));
    await select('Street','turn'); await select('Kind','srp'); await click('Question'); await status('模型出题完成');
    assert.deepEqual(posts[0].data.config,{seats:9,depth:300,hero:'bb',street:'turn',kind:'srp'});
    assert.equal(await page.locator('#rbFocus img').count(),0); assert.ok((await text('Focus')).includes(focus));
  }
  async function part(i,action,pct,to) {
    if (i >= await rows().count()) await click('Add');
    const r = rows().nth(i); await r.locator('select').selectOption(action); await r.locator('.rb-pct').fill(String(pct));
    if (to != null) await r.locator('.rb-to').fill(String(to));
    return r;
  }
  it('离线出题、切换配置、批量表达式及单格载入，未完成不能点评', async () => {
    await click('Local'); assert.equal(posts.length,0); assert.match(await text('Node'),/本地示例.*BTN/);
    assert.equal(await page.locator('#rbTable > div').count(),6); assert.equal(await page.locator('#rbBoard button').count(),0);
    assert.equal(await page.locator('#rbGrid button').count(),169); await click('Review'); await status('尚有未分配');
    await page.fill('#rbExpr','22+, AKs, AQo'); await rows().first().getByRole('button',{name:'100% 分配'}).click();
    assert.match(await text('Stats'),/已分配 94（/); assert.equal(posts.length,0);
    await page.click('#rbGrid [data-key="AA"]'); assert.equal(await rows().first().locator('.rb-pct').inputValue(),'100');
    await click('Clear'); assert.match(await text('Stats'),/已分配 88（/);
    await select('Hero','bb'); assert.ok(await page.locator('#rbScene').isHidden());
    await select('Kind','5bet'); await click('Local'); assert.match(await text('Line'),/加注至.*加注至.*加注至.*BB 待行动/);
  });
  it('节点多选分组应用：共同分配自动载入，混合选择不继承，新一组不覆盖旧组', async () => {
    await turn();
    const cells = page.locator('#rbGrid button:enabled'), pressed = page.locator('#rbGrid [aria-pressed="true"]');
    const [a,b,c,d] = await cells.evaluateAll(ns => ns.slice(0,4).map(n => n.dataset.key));
    const cell = k => page.locator(`#rbGrid [data-key="${k}"]`);
    const selected = async (...keys) => {
      assert.deepEqual((await pressed.evaluateAll(ns => ns.map(n => n.dataset.key))).sort(),keys.sort());
      assert.match(await text('Detail'),new RegExp(`已选 ${keys.length} 手牌`));
    };
    assert.equal(await pressed.count(),await cells.count());
    assert.match(await text('Legal'),/下注/);
    await cell(a).click(); await selected(a);
    await cell(b).click(); await selected(a,b);
    await part(0,'check-call',100); await click('Apply');
    const title = k => cell(k).getAttribute('title');
    const titles = await Promise.all([a,b,d].map(title));
    await cell(c).click(); await selected(c);
    await part(0,'bet',35,3); await part(1,'bet',65,7);
    await cell(c).click(); await selected();
    for (const id of ['Apply','Clear']) assert.ok(await page.locator('#rb'+id).isDisabled());
    assert.equal(await rows().locator('.rb-quick:disabled').count(),2);
    await cell(a).click(); await cell(c).click(); await cell(a).click(); await selected(c);
    assert.deepEqual(await rows().locator('.rb-to').evaluateAll(ns => ns.map(n => +n.value)),[3,7]);
    await click('Apply'); assert.deepEqual(await Promise.all([a,b,d].map(title)),titles);
    await cell(a).click(); await cell(b).click(); await selected(a,b);
    assert.equal(await rows().count(),1); assert.equal(await rows().first().locator('select').inputValue(),'check-call');
    await cell(c).click(); await selected(a,b,c);
    assert.match(await text('Detail'),/已有分配不同/); assert.equal(await rows().count(),0);
    assert.ok(await page.locator('#rbApply').isDisabled());
    await cell(a).click(); await cell(b).click(); await selected(c);
    assert.deepEqual(await rows().locator('.rb-pct').evaluateAll(ns => ns.map(n => +n.value)),[35,65]);
    await page.fill('#rbExpr',`${a}, ${b}`); await selected(a,b); await cell(a).click(); await selected(b);
    await page.fill('#rbExpr','not-a-hand'); await selected(); assert.ok(await page.locator('#rbApply').isDisabled());
    await click('Random'); assert.equal(await pressed.count(),1); await pressed.click(); await selected();
    await click('All'); assert.equal(await pressed.count(),await cells.count());
    await cell(d).click(); await selected(d); assert.match(await title(d),/未分配/);
  });
  it('多尺度混频、过牌条件分母、错误与重复点评；失败不丢编辑器草稿', async () => {
    await turn(); assert.equal(await page.locator('#rbTable > div').count(),9);
    assert.match(await text('Table'),/BB · 英雄行动/); assert.match(await text('Line'),/翻前：.*\n翻牌：.*\n转牌：BB 待行动/);
    assert.ok(await page.locator('#rbGrid button:disabled').count() > 0);
    await select('View','entry'); assert.equal(await page.locator('#rbGrid button:disabled').count(),169); await select('View','weight');
    await part(0,'bet',30,3); await part(1,'bet',20,7); await part(2,'check-call',30);
    const r = await part(3,'check-raise',20,1); await click('Apply'); await status('尺度须在'); assert.match(await text('Stats'),/已分配 0（/);
    await r.getByRole('button',{name:'换算为 BB'}).click(); assert.equal(await r.locator('.rb-to').inputValue(),'17.1');
    await click('Apply'); await status('已应用'); assert.match(await text('Stats'),/每格已分配 100%/);
    assert.match(await text('Conditional'),/对手下注 5.7 BB.*\n过牌后跟注：.*（60%）\n过牌后加注至 17.1 BB：.*（40%）/);
    const card = page.locator('#rbGrid button:enabled').first(); await card.click(); assert.equal(await rows().count(),4);
    assert.match(await card.evaluate(b => getComputedStyle(b).backgroundImage),/linear-gradient/);
    assert.deepEqual(await rows().locator('.rb-pct').evaluateAll(ns => ns.map(n => +n.value)),[30,20,30,20]);
    reply = () => [429,{error:'模拟配额限制',retry:'new'}]; await click('Review'); await status('配额限制');
    assert.equal(await rows().count(),4); assert.match(await text('Stats'),/每格已分配 100%/);
    reply = () => [200,{comment}]; await click('Review'); await status('点评已更新');
    assert.equal(await text('Comment'),comment); assert.equal(await page.locator('#rbComment b').count(),0);
    assert.notEqual(posts[1].data.requestId,posts[2].data.requestId); assert.deepEqual({...posts[1].data,requestId:posts[2].data.requestId},posts[2].data); assert.equal(posts[1].kind,'review'); assert.deepEqual(posts[1].data.board,question.board);
    const hand = await card.getAttribute('data-key'); assert.deepEqual(posts[1].data.allocation[hand],[{action:'bet',pct:30,to:3},{action:'bet',pct:20,to:7},{action:'check-call',pct:30},{action:'check-raise',pct:20,to:17.1}]);
    await rows().first().locator('.rb-pct').fill('11'); await click('Review'); await status('尚未应用'); assert.equal(posts.length,3);
    reply = () => [200,{...question,board:['As','As','7c','6d']}]; await click('Question'); await status('当前作答保留');
    assert.equal(await rows().first().locator('.rb-pct').inputValue(),'11'); assert.equal(await text('Comment'),comment);
    await click('Clear'); assert.equal(await text('Comment'),''); assert.match(await text('Stats'),/未完成/);
  });
  it('一个弹窗连续选牌，取消保留草稿，确认才作废分配且沿用行动线', async () => {
    await turn(); await rows().first().getByRole('button',{name:'100% 分配'}).click(); await click('Review'); await status('点评已更新');
    const board = page.locator('#rbBoard button'), preview = page.locator('#rbPreview button'), original = await board.allTextContents(), line = await text('Line');
    await rows().first().locator('.rb-pct').fill('41');
    await board.first().click(); assert.equal(await preview.count(),4); assert.equal(await page.locator('#rbDeck button').count(),52);
    await page.click('#rbDeck [data-card="2h"]'); assert.equal(await preview.nth(1).getAttribute('aria-pressed'),'true');
    assert.ok(await page.locator('#rbDeck [data-card="2h"]').isDisabled()); await page.click('#rbDeck [data-card="3d"]');
    await click('Redraw'); assert.equal(new Set((await preview.allTextContents()).map(s => s.split('：')[1])).size,4);
    await page.locator('#rbPicker').getByRole('button',{name:'取消'}).click(); assert.deepEqual(await board.allTextContents(),original);
    assert.equal(await rows().first().locator('.rb-pct').inputValue(),'41'); assert.equal(await text('Comment'),comment);
    await board.first().click(); await click('Confirm'); assert.equal(await rows().first().locator('.rb-pct').inputValue(),'41');
    await board.first().click(); await page.click('#rbDeck [data-card="2h"]'); await page.click('#rbDeck [data-card="3d"]'); await click('Confirm');
    assert.deepEqual(await board.allTextContents(),['2♥','3♦',...original.slice(2)]); assert.equal(await text('Line'),line);
    assert.equal(await text('Comment'),''); assert.match(await text('Stats'),/已分配 0（/); assert.equal(posts.length,2);
  });
});
