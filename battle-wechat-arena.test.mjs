import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import arena from './wechat/miniprogram/lib/arena.js';
import cards from './wechat/miniprogram/lib/cards.js';
import strategy from './wechat/miniprogram/lib/arena-policy.js';
import {handleHistory} from './battle-history-api.mjs';
import {isHistoryId} from './battle-history.mjs';

const {POS, STACKS, chooseSeat, createHand, act, resign, limits, sizes, perspective} = arena;
const heroPos = 'utg';
const order = ['sb','bb','utg','hj','co','btn'];
function rig({holes={}, board=['2d','3s','7h','9d','Jc'], ...options}={}) {
  const hs = {sb:['4c','5c'],bb:['2h','5h'],utg:['Ac','As'],hj:['Kc','Ks'],co:['Qc','Qs'],btn:['Tc','Ts'],...holes};
  const burns = ['6h','6d','6s'];
  const draw = [...order.map(p=>hs[p][0]), ...order.map(p=>hs[p][1]), burns[0], ...board.slice(0,3), burns[1], board[3], burns[2], board[4]];
  assert.equal(new Set(draw).size,20);
  return createHand({heroPos,...options,deck:cards.abBuildDeck().filter(c=>!draw.includes(c)).concat(draw.reverse())});
}
const move = (h, action='call', amount) => act(h,h.actor,{action,amount},'测试');
async function valid(h) {
  assert.ok(isHistoryId(h.result.handId));
  const result = await handleHistory('save',h.result,{saveHand: async hand => assert.equal(hand,h.result)},(status,body)=>({status,body}));
  assert.deepEqual(result,{status:200,body:{saved:true}});
  assert.equal(arena.bb(h.seats.reduce((n,s)=>n+s.stack,0)),h.seats.reduce((n,s)=>n+s.startStack,0));
}

test('four buy-ins; random, fixed, and backward sequential rotation',()=>{
  assert.deepEqual(STACKS,[200,100,50,25]);
  for (const stack of STACKS) assert.deepEqual(rig({stack}).seats.map(s=>s.startStack),Array(6).fill(stack));
  for (const p of POS) assert.equal(chooseSeat(p).pos,p);
  assert.equal(chooseSeat('random',null,()=>0.999).pos,'bb');
  let next; const seen=[];
  for(let i=0;i<7;i++) { const pick=chooseSeat('sequential',next,()=>0.01); seen.push(pick.pos); next=pick.next; }
  assert.deepEqual(seen,['utg','bb','sb','btn','co','hj','utg']);
});

test('two clockwise deal rounds; call increments vs raise totals; burn cards, orders, snapshots',async()=>{
  const h=rig(); assert.deepEqual(h.initial,{pot:1.5,board:[],stacks:{utg:100,hj:100,co:100,btn:100,sb:99.5,bb:99}});
  assert.deepEqual(h.seats.find(s=>s.pos==='sb').holeCards,['4c','5c']);
  assert.deepEqual(sizes(h).map(x=>x.amount),[2,2.5,3,3.5,4,5,6,100]);
  assert.equal(move(h,'raise',2.5).pot,4); move(h,'fold'); move(h,'fold'); move(h,'fold');
  const sb=move(h), big=move(h);
  assert.deepEqual([sb.amount,sb.pot,sb.stacks.sb,big.amount,big.pot],[2,6,97.5,1.5,7.5]);
  assert.equal(h.actor,'sb'); assert.deepEqual(h.board,['2d','3s','7h']);
  assert.deepEqual(big.board,[]); assert.equal(h.highBet,0); assert.equal(h.minRaise,1);
  for (const street of ['flop','turn','river']) for(const pos of ['sb','bb','utg']) {
    assert.equal(h.street,street); assert.equal(h.actor,pos); move(h,'check');
  }
  assert.deepEqual(h.result.board,['2d','3s','7h','9d','Jc']); assert.equal(h.result.reason,'showdown');
  assert.deepEqual(h.result.winners,['utg']); assert.equal(h.result.net,5); await valid(h);
});

test('short raises reopen only on cumulative full increment; all-in calls are capped',()=>{
  for(const [third,reopens] of [[8,false],[9,true]]) {
    const h=rig({stacks:{utg:100,hj:6,co:third,btn:100,sb:100,bb:100}});
    move(h,'raise',5); move(h,'allin'); move(h,'allin'); move(h); move(h,'fold'); move(h,'fold');
    assert.equal(h.actor,'utg'); assert.equal(limits(h).canRaise,reopens); assert.equal(h.minRaise,4);
    const applied=move(h,'raise',15); assert.equal(applied.action,reopens?'raise':'call');
  }
  const h=rig({stacks:{utg:100,hj:6,co:30,btn:30,sb:30,bb:30}});
  move(h,'allin'); assert.deepEqual(moveOnly(move(h,'allin')),{action:'call',amount:6});
});
const moveOnly = ({action,amount}) => ({action,amount});

test('all-in runout settles main and side independently and refunds only excess',async()=>{
  const h=rig({stacks:{utg:10,hj:20,co:30,btn:100,sb:100,bb:100}});
  move(h,'allin'); move(h,'allin'); move(h,'allin'); move(h,'fold'); move(h,'fold'); move(h,'fold');
  assert.deepEqual(h.result.pots,[{eligible:['utg','hj','co'],amount:31.5},{eligible:['hj','co'],amount:20},{refund:'co',amount:10}]);
  assert.deepEqual(h.result.payouts,{utg:31.5,hj:20,co:10}); assert.equal(h.result.pot,51.5);
  assert.deepEqual(h.result.board,['2d','3s','7h','9d','Jc']); await valid(h);
});

test('last funded seat facing a bet still acts; sole survivor receives contested money plus refund',async()=>{
  const h=rig({heroPos:'bb',stack:25,stacks:{utg:10,hj:25,co:25,btn:25,sb:25,bb:25}});
  move(h,'allin'); for(let i=0;i<4;i++) move(h,'fold'); assert.equal(h.actor,'bb');
  assert.deepEqual([limits(h).call,limits(h).canRaise],[9,false]); move(h,'fold');
  assert.deepEqual(h.result.board,[]); assert.deepEqual(h.result.winners,['utg']); assert.equal(h.result.pot,2.5);
  assert.deepEqual(h.result.payouts,{utg:11.5}); assert.equal(h.result.net,-1); await valid(h);
});

test('board ties split odd tenth clockwise, not by hand rank or hero seat',async()=>{
  const h=rig({board:['Ah','Kh','Qh','Jh','Th']});
  move(h,'raise',2.5); move(h); move(h,'fold'); move(h,'fold');
  move(h,'raise',4); move(h,'fold'); move(h); move(h,'fold');
  while (!h.result) move(h,'check'); assert.deepEqual(h.result.payouts,{sb:5.8,utg:5.7}); await valid(h);
});

test('early resign does not draw or use side pots: hero excluded, strongest current live hand wins',async()=>{
  const h=rig({heroPos:'utg',holes:{co:['Kd','Kh']}}); const deck=h.deck.slice(); resign(h);
  assert.deepEqual(h.deck,deck); assert.equal(h.result.actions.length,0); assert.equal(h.result.reason,arena.RESIGN);
  assert.deepEqual(h.result.payouts,{hj:0.8,co:0.7}); assert.equal(h.result.board.length,0); await valid(h);
  const h2=rig({heroPos:'utg',holes:{co:['Kd','Kh']},board:['Qh','4s','4h','9d','Jc']});
  move(h2,'raise',5); move(h2,'fold'); for(let i=0;i<4;i++) move(h2);
  assert.equal(h2.actor,'sb'); move(h2,'bet',20); const pot=h2.pot, cardsLeft=h2.deck.length;
  resign(h2); assert.deepEqual(h2.result.winners,['sb']); assert.equal(h2.result.payouts.sb,pot);
  assert.deepEqual(h2.result.board,['Qh','4s','4h']); assert.equal(h2.deck.length,cardsLeft); assert.equal(h2.result.net,-5); await valid(h2);
});

test('resignation on turn or river uses only the board already dealt', async()=>{
  for(const [street,n] of [['turn',4],['river',5]]) {
    const h=rig({heroPos:'sb',board:['Ah','Kh','Qh','Jh','Th']});
    while(h.street!==street) move(h);
    const board=h.board.slice(); resign(h); assert.deepEqual(h.result.board,board); assert.equal(board.length,n);
    // BB has five hearts on the turn; on the river the board itself is a royal flush.
    assert.deepEqual(h.result.winners,street==='turn'?['bb']:['bb','utg','hj','co','btn']);
    await valid(h);
  }
});

test('offline postflop policy prices draws and takes the free or paid locked split',()=>{
  const h=rig({board:['Ah','Kh','Qh','Jh','Th']});
  while(h.street!=='flop') move(h);
  // SB has no hearts; the multiway wet board does not merit a bluff.
  assert.equal(strategy.localDecision(perspective(h)).action,'check'); move(h,'bet',2);
  // BB holds two hearts and thus has a made flush.
  assert.equal(strategy.localDecision(perspective(h)).action,'raise');
  while(h.street!=='river') move(h);
  assert.equal(strategy.localDecision(perspective(h)).action,'check'); move(h,'bet',5);
  assert.equal(strategy.localDecision(perspective(h)).action,'call');
});

// Exercise the real native Page handlers. Only the bridge, clock, and cloud transport are fakes.
const pageUrl=new URL('./wechat/miniprogram/pages/arena/index.js',import.meta.url);
const nativeRequire=createRequire(pageUrl), pageCode=readFileSync(pageUrl,'utf8');
const tap = dataset => ({currentTarget:{dataset}});
const flush = () => new Promise(resolve=>setImmediate(resolve));
function mount(pos='utg') {
  let page, id=0, now=10000; const calls=[],timers=new Map(),intervals=new Map();
  const schedule = bucket => fn => { bucket.set(++id,fn); return id; };
  const api=(route,input)=>new Promise((resolve,reject)=>calls.push({route,input,resolve,reject}));
  vm.runInNewContext(pageCode,{Page:obj=>{page=obj;}, Date:{now:()=>now}, require:path=>path.endsWith('/service')?{api}:path.endsWith('/arena')?{...arena,createHand:opts=>rig(opts)}:nativeRequire(path),
    setTimeout:schedule(timers),clearTimeout:i=>timers.delete(i),setInterval:schedule(intervals),clearInterval:i=>intervals.delete(i)});
  page.setData=function(data){ Object.assign(this.data,structuredClone(data)); };
  page.onLoad(); page.onShow(); page.changeSeat({detail:{value:2+POS.indexOf(pos)}}); page.start();
  return {p:page,calls,timers,intervals,runAI(){ const [i,fn]=timers.entries().next().value; timers.delete(i); fn(); return calls.at(-1); },
    tick(n){now+=n; intervals.forEach(fn=>fn());},play(action){page.play(tap({turn:page.data.turn,action}));},
    stop(){page.stop(tap({hand:page.hand.handId}));},resign(){page.earlyExit(tap({hand:page.hand.handId}));}};
}

test('native play: timer, private prompts, fold spectates, independent delayed coach, rationale toggle, save and next',async()=>{
  const m=mount(), {p,calls}=m; const initialTurn=p.data.turn;
  m.tick(2500); assert.equal(p.data.seconds,2); assert.equal(p.data.table.filter(s=>s.cards!=='暗牌').length,1);
  m.play('fold'); p.play(tap({turn:initialTurn,action:'call'})); assert.equal(p.hand.actions.length,1);
  assert.match(p.data.status,/旁观/); assert.equal(p.data.seconds,0); const coach=calls[0];
  assert.equal(coach.input.kind,'coach'); assert.equal(coach.input.seq,1); assert.equal(p.hand.actions[0].requestId,coach.input.requestId);
  const promptCards = req => req.input.prompt.match(/"[2-9TJQKA][shdc]"/g).map(c=>JSON.parse(c));
  assert.deepEqual(promptCards(coach),p.hand.seats[0].holeCards);
  const d=m.runAI(); assert.equal(d.input.kind,'decision'); assert.equal(d.input.seq,2); assert.equal(d.input.handId,coach.input.handId);
  assert.equal(isHistoryId(d.input.requestId),true); assert.deepEqual(promptCards(d),p.hand.seats[1].holeCards);
  d.resolve({action:'fold',rationale:'PRIVATE MODEL SUMMARY'}); await flush(); assert.equal(p.hand.actions[1].requestId,d.input.requestId);
  assert.ok(!JSON.stringify(p.data).includes('PRIVATE MODEL SUMMARY'));
  p.toggle(tap({hand:p.hand.handId,seq:2})); assert.match(p.data.rows[1].note,/PRIVATE/);
  const following=m.runAI(); assert.ok(!following.input.prompt.includes('PRIVATE')); following.resolve({action:'fold'}); await flush();
  while(!p.hand.result){m.runAI().resolve({action:'fold',rationale:'ok'});await flush();}
  assert.equal(m.intervals.size,0); const save=calls.at(-1); assert.equal(save.route,'save'); assert.deepEqual(save.input.hand,p.hand.result);
  assert.equal(p.data.table.filter(s=>s.cards==='暗牌').length,0); await valid(p.hand);
  coach.resolve({comment:'晚到的点评',rationale:'策略摘要'}); save.resolve({saved:true}); await flush();
  assert.match(p.data.coachRows[0].text,/晚到的点评/); assert.match(p.data.lastSave,/已保存/);
  assert.equal(p.data.stats.hands,1); p.start(); assert.equal(p.hand.result,null); assert.equal(p.data.coachRows.length,0);
  p.onUnload(); assert.equal(m.intervals.size,0);
});

test('hide/show, stop, early resign/autostart and unload fence delayed cloud replies and timers',async()=>{
  const m=mount('bb'), {p}=m; const first=m.runAI(), old=p.hand, oldTurn=p.data.turn;
  p.onHide(); assert.equal(m.intervals.size,0); assert.equal(m.timers.size,0); p.onShow(); const resumed=m.runAI();
  assert.notEqual(p.data.turn,oldTurn); assert.equal(resumed,first); assert.equal(m.calls.length,1);
  m.resign(); assert.notEqual(old,p.hand); assert.ok(old.result); assert.equal(old.result.actions.length,0); await valid(old);
  const firstSave=m.calls.find(c=>c.route==='save'); resumed.reject(Error('stale')); await flush(); assert.equal(p.hand.actions.length,0);
  const third=m.runAI(), paused=p.hand; m.stop(); assert.equal(m.intervals.size,0); third.resolve({action:'allin'}); await flush();
  assert.equal(paused.result,null); assert.equal(paused.actions.length,0); assert.equal(p.data.stats.hands,1);
  p.start(); m.resign(); const lastSave=m.calls.filter(c=>c.route==='save').at(-1); lastSave.resolve({saved:true}); await flush();
  firstSave.reject(Error('old save')); await flush(); assert.match(p.data.lastSave,/已保存/);
  const last=m.runAI(); p.onUnload(); last.reject(Error('offline')); await flush(); assert.equal(p.hand,null); assert.equal(m.timers.size,0);
});

test('one paid decision survives repeated backgrounding without acting while hidden',async()=>{
  const m=mount('bb'), {p}=m, request=m.runAI();
  p.onHide(); p.onShow(); m.runAI(); p.onHide(); request.resolve({action:'call',rationale:'same result'}); await flush();
  assert.equal(p.hand.actions.length,0); p.onShow(); m.runAI(); await flush();
  assert.equal(m.calls.length,1); assert.equal(p.hand.actions.length,1); assert.equal(p.hand.actions[0].requestId,request.input.requestId); p.onUnload();
});

test('late coach cannot overwrite new hand; explicit local decisions and coach fallback',async()=>{
  const m=mount(),{p}=m; m.play('call'); const coach=m.calls[0]; const d=m.runAI();
  coach.reject(Error('当前为离线模式')); d.reject(Error('今日 AI 调用额度已用完')); await flush();
  assert.match(p.data.coachRows[0].text,/本地点评（离线模式）/); assert.match(p.data.rows[1].source,/本地策略（今日额度已用完）/);
  assert.ok(!p.hand.actions[1].requestId); assert.equal(p.hand.actions[1].action,'raise');
  m.stop(); p.start(); m.play('call'); const delayed=m.calls.at(-1); p.onHide(); p.onShow(); delayed.resolve({comment:'STALE COACH'}); await flush();
  assert.ok(!JSON.stringify(p.data).includes('STALE COACH')); assert.equal(p.data.coachRows[0].pending,false);
  m.stop(); p.start(); m.play('call'); const stale=m.calls.at(-1); m.resign(); stale.resolve({comment:'WRONG HAND'}); await flush();
  assert.ok(!JSON.stringify(p.data).includes('WRONG HAND')); p.onUnload();
});

test('hero sizing selects street total, prevents stale double tap, and survives coach updates',async()=>{
  const m=mount(), {p}=m; const turn=p.data.turn;
  m.play('size'); assert.equal(p.hand.actions.length,0);
  p.selectSize({...tap({turn}), detail:{value:'2'}}); m.play('size');
  assert.deepEqual(moveOnly(p.hand.actions[0]),{action:'raise',amount:2.5}); assert.equal(p.hand.pot,4);
  p.play(tap({turn,action:'fold'})); assert.equal(p.hand.actions.length,1); p.onUnload();
});
