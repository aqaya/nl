import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
const read = p => readFileSync(new URL(p,import.meta.url),'utf8');
const require = createRequire(import.meta.url), root = './wechat/miniprogram/';
const html = read('./poker-range-analyzer.html'), shared = require(root+'lib/course-ui');
const names = ['转牌对双方范围的影响','价值下注与过度保护','河牌诈唬与阻断牌','组合数与抓诈唬','多人底池决策','深筹码3bet底池','针对娱乐玩家的剥削','完整牌局动态决策'];
const coursePath = 'exercise/pages/course/index', taboo = '未答不可见';
const fixture = (id,phase='hero',version=1,step=1) => ({id,stage:8,phase,version,step,total:2,
  question:{heroCards:['As','Td'],board:['3h','9s','Qc'],context:'按钮位，底池 12 BB。',prompt:`第 ${step} 步怎么打？`,choices:['过牌','下注 6 BB']},
  feedback:phase === 'done' ? '点评：考虑对方继续范围。' : taboo,solution:{recommended:'过牌',explanation:'保留摊牌价值。',comparison:'下注难以得到更差牌跟注。',takeaway:phase==='done' ? '先想清楚下注对象。' : taboo}});
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const evt = data => ({currentTarget:{dataset:data}});
function native(path,svc,wx) {
  let p; const req=createRequire(new URL(root+path+'.js',import.meta.url));
  new Function('Page','require','wx',read(root+path+'.js'))(def=>{p=def;},n=>n.endsWith('/service') ? svc : req(n),wx);
  p.setData = data => Object.assign(p.data,data); return p;
}

test('standalone desktop includes exactly the native catalog and lesson controller',()=>{
  assert.equal(html.split('/* BEGIN shared course-ui */\n')[1].split('/* END shared course-ui */')[0],read(root+'lib/course-ui.js').split('module.exports =')[0]);
  assert.deepEqual(shared.courses.map(c=>[c.stage,c.name,c.stars]),names.map((n,i)=>[i+1,n,[5,5,5,5,4,4,4,5][i]]));
});

test('native launcher and selected course are local; custom table remains a separate explicit choice',()=>{
  const app=JSON.parse(read(root+'app.json'));assert.ok(app.subpackages.some(p=>p.root==='exercise' && p.pages.includes('pages/course/index') && p.pages.includes('pages/table/index')));
  const calls=[],p=native('pages/exercise/index',null,{navigateTo:({url,complete})=>{calls.push(url);complete();}});
  p.onReady?.();assert.deepEqual(calls,[]);assert.deepEqual(p.data.courses,shared.courses);
  p.enterCourse(evt({stage:8}));p.enter();assert.deepEqual(calls,['/'+coursePath+'?stage=8','/exercise/pages/table/index']);
});

test('native: tagged requests, locked retries, same-hand follow-up, stale version sync, review and owner change',async()=>{
  let tag='alice',response, sessions=0; const calls=[];
  const svc={hasSession:()=>true,currentTag:()=>tag,session:async()=>{++sessions;return tag;},api:async(route,b,owner)=>{calls.push({route,b,owner});return response(b);}};
  const p=native(coursePath,svc,{});p.onLoad({stage:'8'});p.onShow();assert.equal(sessions,0);
  response=b=>fixture(b.id);await Promise.all([p.start(),p.start()]);const {id,requestId,config}=calls[0].b;
  assert.match(id,uuid);assert.match(requestId,uuid);assert.deepEqual(config,{stage:8});assert.equal(calls.length,1);assert.ok(!JSON.stringify(p.data).includes(taboo));
  response=()=>{throw Error('连接中断');};await p.answer(evt({index:1}));await p.answer(evt({index:0}));assert.equal(calls.length,2);
  response=b=>fixture(b.id,'hero',2,2);await p.retry();assert.deepEqual(calls[1],calls[2]);assert.equal(p.data.hand.step,2);
  assert.deepEqual(calls[1].b,{id,version:1,requestId:calls[1].b.requestId,action:'answer',amount:1});
  response=()=>{throw Object.assign(Error('版本已变更'),{status:409});};await p.answer(evt({index:0}));
  response=b=>fixture(b.id,'opponent',3,2);await p.retry();assert.deepEqual(calls.at(-1),{route:'exercise-get',b:{id},owner:'alice'});
  response=b=>fixture(b.id,'review',4,2);await p.next();assert.equal(calls.at(-1).b.version,3);assert.ok(!JSON.stringify(p.data).includes(taboo));
  response=b=>fixture(b.id,'done',5,2);await p.next();assert.equal(p.data.hand.solution.length,4);assert.equal(calls.at(-1).b.version,4);
  let finish; response=b=>new Promise(ok=>{finish=()=>ok(fixture(b.id));});const waiting=p.start();await Promise.resolve();
  assert.notEqual(calls.at(-1).b.id,id);tag='bob';finish();await waiting;assert.equal(p.data.hand,null);assert.ok(calls.every(c=>c.owner==='alice'));
});

let chromium;for(const pkg of [process.env.PLAYWRIGHT_CORE,'playwright-core'].filter(Boolean)) {
  try {({chromium}=require(pkg));break;}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;}
}
test('desktop Chrome: browse, answer a multi-step hand, generate a review and discard late replies', {skip:!chromium && 'Install playwright-core'},async t=>{
  const browser=await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:900}}),calls=[],errors=[];let response;
  page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(5000);
  await page.route(/^https?:/,async r=>{const path=new URL(r.request().url()).pathname;
    if(path==='/')return r.fulfill({contentType:'text/html; charset=utf-8',body:html});
    if(!path.startsWith('/api/exercise/'))return r.abort();
    const b=r.request().postDataJSON(),verb=path.split('/').pop();calls.push({verb,b});assert.equal(r.request().method(),'POST');
    await r.fulfill({json:await response(b)});
  });
  const btn=name=>page.getByRole('button',{name,exact:true}), title=t=>page.getByRole('heading',{name:t,exact:true}).waitFor();
  await page.goto('http://127.0.0.1:8787/');await page.locator('#exerciseTab').click();await page.locator('#courseOpen').click();
  const tiles=page.locator('.course-tile');assert.equal(await tiles.count(),8);
  for(let i=0;i<8;i++)assert.ok((await tiles.nth(i).innerText()).includes(names[i]));
  await tiles.last().click();await title(names[7]);assert.deepEqual(calls,[]);
  let release;response=b=>new Promise(ok=>{release=()=>ok(fixture(b.id));});await btn('从题库抽题').click();await page.locator('#courseStatus').getByText('正在从题库抽题…').waitFor();
  assert.ok(await btn('从题库抽题').isDisabled());while(!release) await new Promise(setImmediate);release();await title('第 1 步怎么打？');
  assert.doesNotMatch(await page.locator('#courseSpace').textContent(),/未答不可见|保留摊牌价值/);
  response=b=>fixture(b.id,'hero',2,2);await btn('B　下注 6 BB').click();await title('第 2 步怎么打？');
  await page.setViewportSize({width:360,height:760});assert.ok(await page.locator('#courseSpace').evaluate(n=>n.scrollWidth<=n.clientWidth));
  response=b=>fixture(b.id,'review',3,2);await btn('A　过牌').click();await btn('查看 AI 解析').waitFor();
  response=b=>fixture(b.id,'done',4,2);await btn('查看 AI 解析').click();await title('AI 解题');
  for(const field of ['建议选择','解题思路','选项对比','带走一点'])await title(field);
  assert.deepEqual(calls.map(x=>x.verb),['start','act','act','next']);assert.deepEqual(calls.map(x=>x.b.version),[undefined,1,2,3]);
  assert.deepEqual(calls.map(x=>x.b.amount),[undefined,1,0,undefined]);assert.ok(calls.every(x=>uuid.test(x.b.requestId)));
  release=null;response=b=>new Promise(ok=>{release=()=>ok(fixture(b.id));});await btn('同阶段再来一题').click();await btn('切换阶段').click();await tiles.first().click();
  while(!release)await new Promise(setImmediate);const arrived=page.waitForResponse(r=>r.url().endsWith('/start'));release();await arrived;await title(names[0]);assert.ok(await btn('从题库抽题').isEnabled());
  await btn('切换阶段').click();await btn('返回自定义练习').click();assert.ok(await page.locator('#exForm').isVisible());assert.deepEqual(errors,[]);
});
