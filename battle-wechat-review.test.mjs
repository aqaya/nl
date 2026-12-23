import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isOpportunityQuery, isNotebookRef } from './battle-history.mjs';
import { metrics } from './battle-stats.mjs';
const base=new URL('./wechat/miniprogram/',import.meta.url), require=createRequire(import.meta.url);
const {abRiverCallSpot,abRiverCallEquity,randomRange}=require('./wechat/miniprogram/review/river.js');
const tick=()=>new Promise(r=>setImmediate(r));
function assertInk(parts, original, colored) {
  assert.equal(parts.map(p=>p.text).join(''),original);
  assert.deepEqual(parts.filter(p=>p.tone).map(p=>[p.text,p.tone]),colored);
}
const tap=(dataset={})=>({currentTarget:{dataset}}), value=value=>({detail:{value}});
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', endedAt='2026-11-30T18:00:00.000Z';
// Run actual Page handlers with the native page/view boundary and deferred service replies.
function page(name) {
  const path=name==='stats'?'pages/data/stats':`review/pages/${name}/index`;
  const file=new URL(path+'.js',base), local=createRequire(file);
  const calls=[], nav=[], alerts=[], modals=[], timers=new Map(), draw=[];
  const api=(route,body)=>new Promise((resolve,reject)=>calls.push({route,body,resolve,reject}));
  const wx={navigateTo:v=>nav.push(v.url),showModal:v=>modals.push(v),enableAlertBeforeUnload:()=>alerts.push(true),disableAlertBeforeUnload:()=>alerts.push(false),
    createCanvasContext:()=>new Proxy({},{get:(_,k)=>(...args)=>draw.push([k,...args])})};
  let p, nextTimer=0;
  new Function('require','Page','wx','setInterval','clearInterval',readFileSync(file,'utf8'))(s=>s.endsWith('/lib/service')?{api}:local(s),o=>{p=o;},wx,fn=>{timers.set(++nextTimer,fn);return nextTimer;},id=>timers.delete(id));
  p.setData=function(patch,cb) { Object.assign(this.data,structuredClone(patch)); cb?.(); };
  p.createSelectorQuery=()=>({select(){return this;},boundingClientRect(cb){cb({width:120,height:70});return this;},exec(){}});
  const wxml=readFileSync(new URL(path+'.wxml',base),'utf8');
  for (const [,fn] of wxml.matchAll(/bind(?:tap|change|input)="(\w+)"/g)) assert.equal(typeof p[fn],'function',`missing ${name}.${fn}`);
  function take(route,body) { const c=calls.shift();assert.equal(c?.route,route);assert.deepEqual(c.body,body);return c; }
  async function reply(route,body,response) {take(route,body).resolve(response);await tick();}
  return {p,wx,nav,alerts,modals,timers,calls,draw,take,reply};
}
function hand({cost=10,bet=10}={}) {
  const seats=['utg','hj','co','btn','sb','bb'].map((pos,i)=>({pos,startStack:pos==='bb'?cost+10:100,holeCards:[['3c','6h'],['4h','5h'],['8d','Td'],['Jc','Th'],['Qh','Qd'],['Ad','Kc']][i]}));
  const stacks=Object.fromEntries(seats.map(s=>[s.pos,s.startStack]));stacks.bb--;stacks.sb-=.5;
  const board=['As','9h','7d','4c','2s'],blinds={sb:.5,bb:1}, initial={pot:1.5,board:[],stacks:{...stacks}},actions=[];
  let pot=1.5;
  function move(pos,street,action,cost,amount=cost) {pot+=cost;stacks[pos]-=cost;actions.push({pos,street,action,amount,seq:actions.length+1,requestId:'request-'+(actions.length+1),pot,stacks:{...stacks},board:board.slice(0,{preflop:0,flop:3,turn:4,river:5}[street])});}
  for (const pos of ['utg','hj','co','btn']) move(pos,'preflop','fold',0);
  move('sb','preflop','raise',9.5,10);move('bb','preflop','call',9);
  for (const street of ['flop','turn']) for (const pos of ['sb','bb']) move(pos,street,'check',0);
  move('sb','river','bet',bet);move('bb','river','call',cost);
  return {handId:id,startedAt:endedAt,endedAt,heroPos:'bb',seats,initial,actions,blinds,board,pot,winners:['bb'],payouts:{bb:20+2*cost,sb:bet-cost},pots:bet>cost?[{refund:'sb',amount:bet-cost}]:[],net:10+cost,reason:'摊牌'};
}
const prompt={heroPos:'bb',heroCards:['Ad','Kc'],street:'flop',board:['As','9h','7d','SECRET'],blinds:{sb:.5,bb:1},pot:10,stacks:hand().initial.stacks,
  actions:[{street:'preflop',pos:'btn',action:'raise',amount:3},{street:'flop',pos:'bb',action:'SECRET-ACTION'}],comment:'SECRET-COMMENT'};
const heroInk=[['A♦','red'],['K♣','black']], flopInk=[['A♠','black'],['9♥','red'],['7♦','red']];
const reveal={action:'call',amount:3,comment:'COACH Q♥',rationale:'RATIONALE'};

test('river price uses only conserved pre-action stacks; uncalled overbet is never part of winnings',()=>{
  const h=hand({cost:7,bet:50}), n=h.actions.length;
  const spot=abRiverCallSpot(h,n);
  assert.deepEqual(spot,{heroCards:['Ad','Kc'],board:h.board,pot:70,cost:7,finalPot:34,threshold:7/34});
  h.actions[n-1].action='fold';h.actions[n-1].pot=999;h.seats[4].holeCards=['Ac','Ah'];assert.deepEqual(abRiverCallSpot(h,n),spot);
  assert.equal(abRiverCallSpot(h,n-1),null);assert.equal(abRiverCallSpot(h,n+1),null);
  h.actions[0].pot+=1;assert.equal(abRiverCallSpot(h,n),null);
  const multi=hand();multi.actions[0].action='check';assert.equal(abRiverCallSpot(multi,n),null);
});
test('equity enumerates weighted unblocked combos including chops and explicit cards',()=>{
  const h=hand(), s=abRiverCallSpot(h,h.actions.length);
  for (const [range,count,eq] of [['AA',1,0],['QQ:100',6,1],['AKs, AKo',6,.5],['Qh Qd',1,1],['AA,QQ:50,AKs:25,AKo:25',13,3.75/5.5]]) {
    const r=abRiverCallEquity(s,range);assert.equal(r.combos,count);assert.ok(Math.abs(r.equity-eq)<1e-10);assert.ok(Math.abs(r.ev-(eq*40-10))<1e-10);
  }
  for (const range of ['','QQ:0','AsQh','Ad,Qh','QQ,typo','QQ:120','AKs-JTo','QQ-ATs','QdQd']) assert.equal(abRiverCallEquity(s,range),null,range);
  assert.ok(abRiverCallEquity(s,randomRange(s)).combos>0);
});
test('overview consumes grouped stats, pools hits/opps, chronological trend, last30 daily query, stale responses and query filter',async()=>{
  const {p,reply,take,nav,draw}=page('stats');p.onLoad();p.onShow();const timeZone=p.data.timeZone;
  const first=take('stats',{period:'day',timeZone});p.changePeriod(value(1));
  const row=(period,hits,opportunities,net)=>({period,hands:4,net,bb100:25*net,profitRate:{hits:1,opportunities:4},...Object.fromEntries(metrics.map(k=>[k,{hits,opportunities}]))});
  const rows=[row('2026-W45',1,2,-1),row('2026-W46',0,8,3)];
  await reply('stats',{period:'week',timeZone},{period:'week',timeZone,rows});
  const daily=take('stats',{period:'day',timeZone});await p.changeWindow(value(2));
  daily.resolve({period:'day',timeZone,rows:[]});first.reject(Error('stale'));await tick();
  assert.equal(p.data.metrics.length,10);assert.equal(p.data.metrics[0].value,'10% (1/10)');assert.equal(p.data.rows[0].period,'2026-W46');assert.match(p.data.trend,/累计 \+2 BB/);
  assert.ok(draw.some(([k])=>k==='draw'));assert.match(p.data.coverage,/8 手/);
  const query=()=>{p.opportunity(tap({index:0}));return JSON.parse(decodeURIComponent(nav.at(-1).split('?q=')[1]));};
  assert.deepEqual(query(),{metric:'vpip',hits:1,ops:10,label:'VPIP · 自愿入池',period:'week',from:null,to:null,timeZone});
  await p.changeWindow(value(1));assert.equal(query().from,'2026-W46');await p.changeWindow(value(4));assert.equal(query().to,'2026-W45');
  p.load();await reply('stats',{period:'week',timeZone},{period:'week',timeZone,rows});p.changeWindow(value(0));
  const d=new Date(), today=[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
  await reply('stats',{period:'day',timeZone},{period:'day',timeZone,rows:[row('2001-01-01',0,1,123),row(today,1,1,2)]});
  assert.equal(query().period,'day');assert.equal(query().to,today);assert.match(p.data.coverage,/4 手/);
  const dd=(Date.parse(query().to)-Date.parse(query().from))/86400000;assert.equal(dd,29);
});
test('opportunity cursor survives empty batch and retry, settlement links to exact step',async()=>{
  const {p,reply,take,nav}=page('opportunities');const q={metric:'wsd',period:'day',timeZone:'UTC',from:null,to:null};
  p.onLoad({q:encodeURIComponent(JSON.stringify({...q,hits:1,ops:2,label:'WSD'}))});const cursor={endedAt,handId:id};
  assert.ok(isOpportunityQuery({...q,cursor}));await reply('opportunities',{...q,cursor:null},{rows:[],nextCursor:cursor});assert.ok(p.data.more);
  p.loadMore();take('opportunities',{...q,cursor}).reject(Error('offline'));await tick();assert.ok(p.data.more);
  p.loadMore();await reply('opportunities',{...q,cursor},{rows:[{handId:id,endedAt,heroPos:'bb',step:13,action:'settlement',street:'settlement',hit:true}],nextCursor:null});
  assert.match(p.data.status,/命中 1/);assert.match(p.data.status,/不一致/);p.replay(tap({index:0}));assert.equal(nav[0],`/review/pages/replay/index?handId=${id}&step=13`);
  p.reset();const stale=take('opportunities',{...q,cursor:null});p.onUnload();stale.resolve({rows:[],nextCursor:null});await tick();assert.ok(p.data.busy);
});
test('replay pages lists, progressive seeking and autoplay; selective cards, verified notes, bookmark and refund',async()=>{
  const list=page('replay');list.p.onLoad({});const h=hand({cost:7,bet:50}), summary={...h,heroCards:h.seats[5].holeCards};
  const tied={...summary,startedAt:'2026-12-14T09:05:00',winners:['bb','utg']};
  await list.reply('list',{page:1},{hands:[tied,...Array(19).fill(summary)]});assert.ok(list.p.data.nextPage);
  const first=list.p.data.hands[0];assert.equal(first.shortDate,'12/14 09:05');assert.equal(first.winnerLabel,'2 人');assert.equal(first.winners,'BB、UTG');
  assertInk(first.heroParts,first.hero,heroInk);
  list.p.nextPage();await list.reply('list',{page:2},{hands:[]});assert.equal(list.p.data.nextPage,false);
  list.p.openHand(tap({id}));assert.match(list.nav[0],/replay\/index\?handId=/);
  const {p,reply,take,timers}=page('replay'), n=h.actions.length;
  const notes=[{handId:id,seq:5,requestId:'request-5',kind:'decision',rationale:'opponent secret Q♥'},
    {handId:id,seq:6,requestId:'request-6',kind:'coach',comment:'hero comment',rationale:'hero rationale'},
    {handId:id,seq:6,requestId:'other',kind:'coach',comment:'wrong feedback'}];
  p.onLoad({handId:id,step:'5'});await reply('get',{handId:id},{hand:h,feedback:notes});
  assert.equal(p.data.view.step,5);assert.equal(p.data.view.board,'无');assert.equal(p.data.view.seats.find(s=>s.pos==='SB').cards,'未公开');assert.equal(p.data.view.timeline[1].actions.length,0);
  assertInk(p.data.view.seats.find(s=>s.hero).cardParts,'A♦ K♣',heroInk);
  assert.doesNotMatch(JSON.stringify(p.data),/opponent secret|hero comment|wrong feedback|Q♥|A♠/);
  p.toggleNote();assertInk(p.data.noteParts,'opponent secret Q♥',[['Q♥','red']]);
  p.slider(value(n));assert.equal(p.data.view.step,5);p.play();[...timers.values()][0]();assert.equal(p.data.view.step,6);p.onHide();assert.equal(timers.size,0);assert.match(p.data.note,/hero rationale/);
  p.save();const stale=take('notebook-add',{handId:id,seq:6});p.next();stale.resolve({ok:true});await tick();assert.equal(p.data.notice,'');assert.equal(p.data.view.board,'A♠ 9♥ 7♦');
  assertInk(p.data.view.boardParts,p.data.view.board,flopInk);
  const streetCards=p.data.view.timeline[1].board;
  streetCards.forEach((c,i)=>assertInk(c.parts,c.label,[flopInk[i]]));
  assert.equal(streetCards.length,3);assert.doesNotMatch(JSON.stringify(p.data),/Q♥|4♣|2♠/);
  while(p.data.view.step<n)p.next();p.toggleAnalysis();assert.match(p.data.price,/34 BB/);assert.match(p.data.price,/43 BB/);p.editRange(value('QQ:50'));p.calculate();assert.match(p.data.result,/\+27 BB/);
  p.random();assert.equal(p.data.result,'');p.next();assert.equal(p.data.view.final,true);assert.match(p.data.view.summary,/未跟注退回：SB 43 BB/);assert.equal(p.data.view.seats.find(s=>s.pos==='SB').winner,false);
  assert.equal(p.data.view.seats.find(s=>s.pos==='SB').cards,'Q♥ Q♦');assert.equal(p.data.note,'');p.toggleNote();assert.match(p.data.note,/opponent secret/);assert.doesNotMatch(p.data.note,/wrong feedback/);
  p.slider(value(0));assert.equal(p.data.note,'');assert.equal(p.data.view.board,'无');
  p.fullRecord();assert.equal(p.data.view.final,true);
  const call=p.data.view.timeline.at(-1).actions.at(-1);
  assert.equal(call.seq,n);assert.equal(call.stack,'7 BB → 0 BB');assert.equal(call.pot,'77 BB');
});
test('quick fold before the first action marks the hero only at settlement without a coach step',async()=>{
  const arena=require('./wechat/miniprogram/lib/arena'), h=arena.createHand({handId:id,heroPos:'bb'});arena.quickFold(h);
  const {p,reply}=page('replay');p.onLoad({handId:id});await reply('get',{handId:id},{hand:h.result,feedback:[]});
  const hero=()=>p.data.view.seats.find(s=>s.hero);
  assert.equal(hero().folded,false);p.next();assert.equal(hero().folded,true);assert.equal(p.data.view.final,true);
  assert.match(p.data.view.summary,/快捷弃牌并开始下一局/);assert.equal(p.data.view.canSave,false);assert.deepEqual(p.data.heroNotes,[]);
});
test('replay discloses only linked public notes, hides historical source tags, and refreshes the current step',async()=>{
  const {p,reply,calls}=page('replay'), h=hand();
  const sources=['云端模型','云端策略','本地策略（模型不可用）','未知旧来源','云端模型','玩家','云端模型','玩家超时'];
  h.reason='云端已结算';
  sources.forEach((source,i)=>h.actions[i].source=source);delete h.actions[2].requestId;
  const row=(seq,kind,fields)=>({handId:id,seq,requestId:h.actions[seq-1].requestId,kind,status:'ok',...fields});
  const notes=[row(1,'decision',{rationale:'MODEL',comment:'BAD'}),row(1,'coach',{comment:'BAD'}),
    row(2,'decision',{rationale:'RULE'}),row(3,'decision',{rationale:'BAD'}),row(4,'decision',{rationale:'OLD'}),
    row(5,'decision',{status:'unavailable',rationale:'BAD'}),row(6,'coach',{handId:'other',comment:'BAD'}),
    row(6,'coach',{requestId:'other',comment:'BAD'}),row(7,'coach',{requestId:h.actions[5].requestId,comment:'BAD'}),
    row(6,'decision',{rationale:'BAD'}),row(8,'coach',{comment:'BAD'})];
  const refresh=()=>reply('get',{handId:id},{hand:h,feedback:notes});
  const hidden=()=>assert.doesNotMatch(JSON.stringify(p.data),/MODEL|RULE|OLD|BAD|云端|本地策略|未知旧来源|来源：/);
  p.onLoad({handId:id,step:1});await refresh();hidden();assert.equal(p.data.noteTitle,'决策依据');
  p.toggleNote();assert.equal(p.data.note,'MODEL');p.toggleNote();hidden();
  p.next();hidden();assert.equal(p.data.noteTitle,'决策依据');p.toggleNote();assert.equal(p.data.note,'RULE');
  p.next();hidden();assert.equal(p.data.emptyNote,'本步未记录决策依据。');assert.equal(p.data.gated,false);
  p.next();hidden();assert.equal(p.data.noteTitle,'决策依据');p.toggleNote();assert.equal(p.data.note,'OLD');
  p.next();assert.match(p.data.emptyNote,/不可用/);hidden();p.next();assert.equal(p.data.noteTitle,'我的行动点评');assert.match(p.data.emptyNote,/刷新/);hidden();
  notes.push(row(6,'coach',{comment:'LATE',rationale:'PRICE'}));p.readHand();await refresh();
  assert.equal(p.data.view.step,6);assert.equal(p.data.note,'LATE\n点评依据：PRICE');hidden();
  p.next();assert.equal(p.data.emptyNote,'本步未记录决策依据。');p.next();assert.equal(p.data.noteTitle,'超时自动行动');hidden();
  assert.deepEqual(h.actions.slice(0,sources.length).map(a=>a.source),sources);
  p.fullRecord();hidden();assert.equal(p.data.heroNotes.find(n=>n.seq===6).text,'LATE\n点评依据：PRICE');
  assert.match(p.data.heroNotes.find(n=>n.seq===8).empty,/不是玩家主动操作/);
  p.toggleNote();assert.match(p.data.note,/决策依据：RULE/);assert.doesNotMatch(p.data.note,/BAD|LATE/);p.toggleNote();hidden();
  notes.pop();p.readHand();await refresh();assert.match(p.data.heroNotes.find(n=>n.seq===6).empty,/刷新/);
  notes.push(row(6,'coach',{status:'unavailable'}));p.readHand();await refresh();assert.match(p.data.heroNotes.find(n=>n.seq===6).empty,/不可用/);
  p.previous();assert.equal(p.data.heroNotes.length,0);assert.equal(calls.length,0);
});
test('notebook pages and exact refs, blind prompt then reveal, stale response and confirmed remove',async()=>{
  const {p,reply,take,calls,modals}=page('training');const ref={handId:id,seq:2}, row={...ref,street:'flop',endedAt,heroPos:'bb'};assert.ok(isNotebookRef(ref));
  p.onLoad({mode:'notebook'});await reply('notebook-list',{page:1},{rows:[row],hasMore:true});p.next();await reply('notebook-list',{page:2},{rows:[row],hasMore:false});
  p.startNotebook(tap({index:0}));const stale=take('notebook-prompt',ref);p.back();await reply('notebook-list',{page:2},{rows:[row],hasMore:false});stale.resolve(prompt);await tick();assert.equal(p.data.question,null);
  p.startNotebook(tap({index:0}));await reply('notebook-prompt',ref,prompt);assert.doesNotMatch(JSON.stringify(p.data),/SECRET/);
  assertInk(p.data.question.spotParts,p.data.question.spot,[...heroInk,...flopInk]);
  await p.submit();assert.equal(calls.length,0);p.editAnswer(value('raise'));p.submit();assert.equal(p.data.review.length,0);await reply('notebook-reveal',ref,reveal);
  const result=p.data.review[0];assertInk(result.spotParts,result.spot,[...heroInk,...flopInk]);assertInk(result.comparisonParts,result.comparison,[['Q♥','red']]);
  assert.match(p.data.review[0].comparison,/raise[\s\S]+COACH[\s\S]+RATIONALE/);p.back();await reply('notebook-list',{page:2},{rows:[row],hasMore:false});p.remove(tap({index:0}));modals.pop().success({confirm:false});assert.equal(calls.length,0);
  p.remove(tap({index:0}));modals.pop().success({confirm:true});await reply('notebook-remove',ref,{ok:true});await reply('notebook-list',{page:1},{rows:[],hasMore:false});
});
test('three scenarios: ten distinct blind prompts before any reveal, cancel/confirm group exit and stale review',async()=>{
  const {p,reply,calls,take,modals,alerts}=page('training');const refs=Array.from({length:15},(_,i)=>({handId:id.replace(/^a{8}/,i.toString(16).padStart(8,'0')),seq:2}));
  const scenarios={bbVsBtn:refs,facingThreeBet:[refs[0]],flopCBet:[]};p.onLoad({mode:'drill'});await reply('drill-list',{},{scenarios});assert.deepEqual(p.data.scenarios.map(c=>c.count),[15,1,0]);
  p.startGroup(tap({key:'bbVsBtn'}));assert.deepEqual(alerts,[true]);p.back();modals.pop().success({confirm:false});assert.equal(p.data.stage,'practice');
  const seen=[];
  for(let i=0;i<10;i++) {assert.equal(calls.length,1);const target=calls[0].body;assert.ok(refs.some(r=>r.handId===target.handId));seen.push(target);await reply('drill-prompt',target,prompt);
    assert.doesNotMatch(JSON.stringify(p.data),/SECRET|COACH/);p.editAnswer(value('call'));p.editReason(value(`reason ${i}`));p.submit();}
  assert.equal(new Set(seen.map(r=>r.handId)).size,10);
  for(const target of seen) {assert.equal(p.data.review.length,0);await reply('drill-reveal',target,reveal);}
  for (const r of p.data.review) assertInk(r.spotParts,r.spot,[...heroInk,...flopInk]);
  assert.equal(p.data.review.length,10);assert.match(p.data.review[9].comparison,/reason 9/);assert.deepEqual(alerts,[true,false]);
  p.back();await reply('drill-list',{},{scenarios});p.startGroup(tap({key:'facingThreeBet'}));await reply('drill-prompt',refs[0],prompt);p.editAnswer(value('call'));p.submit();
  const stale=take('drill-reveal',refs[0]);p.back();modals.pop().success({confirm:true});await reply('drill-list',{},{scenarios});stale.resolve(reveal);await tick();assert.equal(p.data.stage,'list');assert.equal(p.data.review.length,0);assert.deepEqual(alerts,[true,false,true,false]);
});
