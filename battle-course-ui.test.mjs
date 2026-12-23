import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {battleServer} from './battle-server.mjs';
const read = p => readFileSync(new URL(p,import.meta.url),'utf8');
const require = createRequire(import.meta.url), root = './wechat/miniprogram/';
const html = read('./poker-range-analyzer.html'), shared = require(root+'lib/course-ui');
const names = ['转牌对双方范围的影响','价值下注与过度保护','河牌诈唬与阻断牌','组合数与抓诈唬','多人底池决策','深筹码3bet底池','针对娱乐玩家的剥削','完整牌局动态决策'];
const coursePath = 'exercise/pages/course/index', taboo = '未答不可见';
const fixture = (id,phase='hero',version=1,step=1) => ({id,stage:8,phase,version,step,total:2,
  question:{heroCards:['As','Td'],board:['3h','9s','Qc'],context:'按钮位，底池 12 BB。',prompt:`第 ${step} 步怎么打？`,choices:['过牌','下注 6 BB']},
  selection:phase === 'done' ? '过牌' : taboo, feedback:phase === 'done' ? '点评：考虑对方继续范围。' : taboo,solution:{recommended:'过牌',explanation:'保留摊牌价值。',comparison:'下注难以得到更差牌跟注。',takeaway:phase==='done' ? '先想清楚下注对象。' : taboo}});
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
  const p=native(coursePath,svc,{});response=b=>fixture(b.id);p.onLoad({stage:'8'});
  assert.equal(sessions,0);assert.deepEqual(calls,[]);
  await p.onShow();assert.equal(calls.length,1);const {id,requestId,config}=calls[0].b;
  assert.equal(p.data.hand.id,id);p.onHide();await p.onShow();await p.onShow();
  assert.match(id,uuid);assert.match(requestId,uuid);assert.deepEqual(config,{stage:8});assert.equal(calls.length,1);assert.ok(!JSON.stringify(p.data).includes(taboo));
  response=()=>{throw Error('连接中断');};await p.answer(evt({index:1}));await p.answer(evt({index:0}));assert.equal(calls.length,2);
  response=b=>fixture(b.id,'hero',2,2);await p.retry();assert.deepEqual(calls[1],calls[2]);assert.equal(p.data.hand.step,2);
  assert.deepEqual(calls[1].b,{id,version:1,requestId:calls[1].b.requestId,action:'answer',amount:1});
  response=()=>{throw Object.assign(Error('版本已变更'),{status:409});};await p.answer(evt({index:0}));
  response=b=>fixture(b.id,'done',3,2);await p.retry();assert.deepEqual(calls.at(-1),{route:'exercise-get',b:{id},owner:'alice'});
  assert.equal(p.data.hand.selection,'过牌');assert.equal(p.data.hand.feedback,'点评：考虑对方继续范围。');assert.equal(p.data.hand.solution.length,4);
  assert.deepEqual(calls.map(c=>c.route),['exercise-start','exercise-act','exercise-act','exercise-act','exercise-get']);
  assert.equal(calls.filter(c=>c.route==='exercise-next').length,0);
  let finish; response=b=>new Promise(ok=>{finish=()=>ok(fixture(b.id));});const waiting=p.start();await Promise.resolve();
  assert.notEqual(calls.at(-1).b.id,id);tag='bob';finish();await waiting;assert.equal(p.data.hand,null);assert.ok(calls.every(c=>c.owner==='alice'));
});

test('native: guests stay offline; returning from login auto-starts once and a failed start retries the original IDs',async()=>{
  let tag='',sessions=0,fail=true;const calls=[],links=[];
  const svc={hasSession:()=>!!tag,currentTag:()=>tag,session:async()=>{++sessions;return tag;},api:async(route,b,owner)=>{
    calls.push({route,b:{...b},owner});if(fail)throw Error('连接中断');return {...fixture(b.id),stage:3};
  }};
  const p=native(coursePath,svc,{navigateTo:({url})=>links.push(url)});p.onLoad({stage:'3'});await p.onShow();
  assert.equal(p.data.guest,true);p.login();assert.deepEqual(links,['/pages/data/account']);p.onHide();
  assert.equal(sessions,0);assert.deepEqual(calls,[]);tag='alice';await p.onShow();
  assert.equal(p.data.guest,false);assert.equal(calls.length,1);const first=calls[0];
  assert.equal(first.route,'exercise-start');assert.equal(first.owner,tag);assert.deepEqual(first.b.config,{stage:3});
  assert.match(first.b.id,uuid);assert.match(first.b.requestId,uuid);assert.ok(p.data.retry);assert.match(p.data.error,/稍后重试/);
  fail=false;p.onHide();await p.onShow();assert.equal(calls.length,1);await p.retry();
  assert.deepEqual(calls,[first,first]);assert.equal(p.data.hand.id,first.b.id);
});

test('fixed questions reveal a single-step answer immediately and never advance a legacy model phase',async()=>{
  for(const phase of ['done','opponent','review']) {
    const calls=[];const svc={hasSession:()=>true,currentTag:()=>'alice',session:async()=>'alice',api:async(route,b)=>{
      calls.push(route);return {...fixture(b.id,route==='exercise-start'?'hero':phase,(b.version||0)+1),stage:1,total:1};
    }};
    const p=native(coursePath,svc,{});p.onLoad({stage:'1'});await p.onShow();
    assert.deepEqual(p.data.hand.heroCards,[{text:'A♠',red:false},{text:'10♦',red:true}]);
    await Promise.all([p.answer(evt({index:0})),p.answer(evt({index:0}))]);
    if(phase==='done') {
      assert.equal(p.data.hand.phase,'done');assert.equal(p.data.hand.selection,'过牌');
      assert.equal(p.data.hand.solution[0].text,'过牌');assert.equal(p.data.hand.feedback,'点评：考虑对方继续范围。');
    } else { assert.equal(p.data.hand,null);assert.match(p.data.error,/重新抽题/); }
    assert.equal(p.next,undefined);await p.retry();assert.deepEqual(calls,['exercise-start','exercise-act']);
  }
});

test('native redraw during a lesson keeps the stage, locks double taps, and retries the same new hand', async()=>{
  const calls=[];let drop=false;const svc={hasSession:()=>true,currentTag:()=>'a',session:async()=>'a',api:async(route,b)=>{
    calls.push({route,b});if(drop)throw Error('连接中断');return route==='exercise-start'?fixture(b.id):fixture(b.id,'hero',2,2);
  }};
  const p=native(coursePath,svc,{});p.onLoad({stage:'8'});await p.onShow();await p.answer(evt({index:0}));
  const first=p.data.hand.id;drop=true;await Promise.all([p.start(),p.start()]);assert.equal(p.data.hand.id,first);assert.equal(p.data.hand.step,2);
  await p.answer(evt({index:1}));await p.start();assert.equal(calls.length,3);drop=false;await p.retry();
  assert.deepEqual(calls[2],calls[3]);assert.notEqual(p.data.hand.id,first);assert.notEqual(calls[0].b.requestId,calls[2].b.requestId);
  assert.deepEqual(calls[2].b.config,{stage:8});assert.equal(p.data.hand.step,1);assert.deepEqual(p.data.hand.solution,[]);
});

let chromium;for(const pkg of [process.env.PLAYWRIGHT_CORE,'playwright-core'].filter(Boolean)) {
  try {({chromium}=require(pkg));break;}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;}
}
test('desktop Chrome: final answer reveals the precomputed multi-step review; late replies are discarded', {skip:!chromium && 'Install playwright-core'},async t=>{
  const browser=await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:900}}),calls=[],errors=[];let response=b=>fixture(b.id),onCourse=false;
  page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(5000);
  await page.route(/^https?:/,async r=>{const path=new URL(r.request().url()).pathname;
    if(path==='/')return r.fulfill({contentType:'text/html; charset=utf-8',body:html});
    if(!path.startsWith('/api/exercise/')) { if(onCourse && r.request().method()==='POST')errors.push(`Unexpected course POST ${path}`);return r.abort(); }
    const b=r.request().postDataJSON(),verb=path.split('/').pop();calls.push({verb,b});assert.equal(r.request().method(),'POST');
    const json=await response(b);if(!json)return r.abort();await r.fulfill({json});
  });
  const btn=name=>page.getByRole('button',{name,exact:true}), title=t=>page.getByRole('heading',{name:t,exact:true}).waitFor();
  await page.goto('http://127.0.0.1:8787/');await page.locator('#exerciseTab').click();onCourse=true;await page.locator('#courseOpen').click();
  const tiles=page.locator('.course-tile');assert.equal(await tiles.count(),8);
  for(let i=0;i<8;i++)assert.ok((await tiles.nth(i).innerText()).includes(names[i]));
  assert.deepEqual(calls,[]);
  let release;const firstReply=new Promise(ok=>{release=ok;});response=()=>firstReply;
  await tiles.last().click();await title(names[7]);
  assert.match(await page.locator('#courseIntro').innerText(),/AI 预生成参考解析.*作答和查看都不调用实时模型/);
  await page.locator('#courseStatus').getByText('正在从题库抽题…').waitFor();assert.ok(await btn('从题库抽题').isHidden());
  release(null);await btn('重试这一步').waitFor();response=b=>fixture(b.id);await btn('重试这一步').click();await title('第 1 步怎么打？');
  assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);assert.deepEqual(calls[0].b.config,{stage:8});
  assert.doesNotMatch(await page.locator('#courseSpace').textContent(),/未答不可见|保留摊牌价值/);
  const suits=page.locator('#courseContent .ex-card');assert.deepEqual(await suits.allTextContents(),['A♠','10♦','3♥','9♠','Q♣']);
  const colors=await suits.evaluateAll(ns=>ns.map(n=>getComputedStyle(n).color));assert.notEqual(colors[0],colors[1]);assert.deepEqual(colors,[colors[0],colors[1],colors[1],colors[0],colors[0]]);
  response=b=>fixture(b.id,'hero',2,2);await btn('B　下注 6 BB').click();await title('第 2 步怎么打？');
  await page.setViewportSize({width:360,height:760});assert.ok(await page.locator('#courseSpace').evaluate(n=>n.scrollWidth<=n.clientWidth));
  response=b=>fixture(b.id,'done',3,2);await btn('A　过牌').click();await title('AI 预生成参考解析');
  await page.getByText('你的选择：过牌',{exact:true}).waitFor();assert.equal(await page.locator('#courseContent details').count(),0);
  await page.getByText('点评：考虑对方继续范围。',{exact:true}).waitFor();
  for(const field of ['建议选择','解题思路','选项对比','带走一点'])await title(field);
  assert.doesNotMatch(await page.locator('#courseSpace').innerText(),/实时 AI 推演|查看 AI 解析|继续推演/);
  assert.equal(calls.filter(x=>x.verb==='next').length,0);assert.deepEqual(calls.map(x=>x.verb),['start','start','act','act']);
  assert.deepEqual(calls.map(x=>x.b.version),[undefined,undefined,1,2]);assert.deepEqual(calls.map(x=>x.b.amount),[undefined,undefined,1,0]);
  assert.ok(calls.every(x=>uuid.test(x.b.requestId) && x.b.id===calls[0].b.id));
  let finishOld;const oldReply=new Promise(ok=>{finishOld=ok;});
  response=b=>{const hand=fixture(b.id);if(b.config.stage===8)return oldReply.then(()=>hand);
    hand.stage=1;hand.question.prompt='阶段一的新题';return hand;};
  await btn('同阶段再来一题').click();await btn('切换阶段').click();await tiles.first().click();await title('阶段一的新题');
  assert.deepEqual(calls.slice(4).map(x=>[x.verb,x.b.config.stage]),[['start',8],['start',1]]);
  const arrived=page.waitForResponse(r=>r.url().endsWith('/start') && r.request().postDataJSON().id===calls[4].b.id);
  finishOld();await (await arrived).finished();await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
  await title(names[0]);await title('阶段一的新题');assert.equal(await page.locator('#courseStatus').innerText(),'');
  await btn('切换阶段').click();await btn('返回自定义练习').click();assert.ok(await page.locator('#exForm').isVisible());assert.deepEqual(errors,[]);
});

test('desktop file:// can browse and select a stage without attempting start', {skip:!chromium && 'Install playwright-core'},async t=>{
  const browser=await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  // Count fetch attempts in the page: Chrome may reject a file: request before it reaches the network.
  await page.addInitScript(()=>{const fetch=window.fetch;window.courseStarts=0;window.fetch=function(input,...args){
    if(new URL(input.url || input,location.href).pathname==='/api/exercise/start')window.courseStarts++;
    return fetch.call(this,input,...args);
  };});
  await page.goto(new URL('./poker-range-analyzer.html',import.meta.url).href);await page.locator('#exerciseTab').click();await page.locator('#courseOpen').click();
  await page.locator('.course-tile').first().click();await page.getByRole('heading',{name:names[0],exact:true}).waitFor();
  assert.match(await page.locator('#courseStatus').innerText(),/本机.*服务/);assert.equal(await page.evaluate(()=>window.courseStarts),0);
});

test('desktop and local bank: skip mid-hand, restart at preflop, then reveal every comparison and example with no model', {skip:!chromium && 'Install playwright-core'}, async t=>{
  const courseDir=await mkdtemp(join(tmpdir(),'course-skip-'));t.after(()=>rm(courseDir,{recursive:true,force:true}));
  let inferences=0;
  const server=battleServer({courseDir,client:{async getSession(){return {status:'disconnected'};},async streamResponse(){inferences++;throw Error('unexpected model call');}}});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>server.close());
  const browser=await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:850}}), btn=name=>page.getByRole('button',{name,exact:true});page.setDefaultTimeout(7000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);await page.locator('#exerciseTab').click();await page.locator('#courseOpen').click();
  const command=async (verb,button)=>{const [reply]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/exercise/'+verb)),button.click()]);assert.equal(reply.status(),200);return reply.json();};
  const first=await command('start',page.locator('.course-tile').last()), pick=page.locator('.course-answer').first();
  await command('act',pick);await page.getByText('决策 2 / 4',{exact:true}).waitFor();
  const next=await command('start',btn('换一题'));await page.getByText('决策 1 / 4',{exact:true}).waitFor();
  assert.notEqual(next.id,first.id);assert.equal(next.stage,8);assert.deepEqual(next.question.board,[]);
  assert.doesNotMatch(JSON.stringify(next),/reviewSteps|answerKey|examples/);
  let final;for(let i=1;i<=4;i++){await page.getByText(`决策 ${i} / 4`,{exact:true}).waitFor();final=await command('act',pick);}
  assert.equal(final.reviewSteps.length,4);assert.equal(final.examples.length,2);
  for(const step of final.reviewSteps)await page.getByText(`${step.street} · 选项对比`,{exact:true}).waitFor();
  for(const ex of final.examples)await page.getByText(ex,{exact:true}).waitFor();assert.equal(inferences,0);
});
