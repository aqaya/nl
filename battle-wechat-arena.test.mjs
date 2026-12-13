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
const bridge = () => ({tag:'account-a',cache:new Map(),events:[],now:10000});
async function mount(pos='utg', state=bridge(), start=true) {
  let page, id=0, network; const calls=[],timers=new Map(),intervals=new Map();
  const schedule = bucket => (fn,delay) => { bucket.set(++id,{fn,delay}); return id; };
  const verify = tag => assert.ok(tag && tag === state.tag,'operation must be scoped to the current authenticated owner');
  const service = {
    ready:()=>state.configured !== false, currentTag:()=>state.tag,
    async session(refresh){ assert.equal(refresh,true); if(state.authGate) await state.authGate; if(!state.tag) throw Error('未登录'); return state.tag; },
    enqueueHand(tag,hand){ verify(tag); if(state.archiveError) throw Error('存储空间不足'); state.events.push(['enqueue',tag,hand.handId]); },
    api(route,input,tag){ verify(tag); state.events.push([route,tag,input.handId || input.hand?.handId]);
      return new Promise((resolve,reject)=>calls.push({route,input,tag,resolve,reject})); }
  };
  const live = {
    async open(tag){ verify(tag); state.events.push(['open',tag]); if(state.openError) throw state.openError; return {hand:structuredClone(state.cache.get(tag) || null)}; },
    write(tag,hand,handId){ verify(tag); if(hand) assert.equal(handId,hand.handId); state.events.push([hand?'write':'clear',tag,handId]);
      if(state.writeError) return Promise.reject(state.writeError); state.cache.set(tag,structuredClone(hand)); return Promise.resolve(); }
  };
  vm.runInNewContext(pageCode,{Page:obj=>{page=obj;}, wx:{onNetworkStatusChange:fn=>{network=fn;},offNetworkStatusChange:()=>{network=null;}}, Date:{now:()=>state.now},
    require:path=>path.endsWith('/service')?service:path.endsWith('/live')?live:path.endsWith('/arena')?{...arena,createHand:opts=>rig(opts)}:nativeRequire(path),
    setTimeout:schedule(timers),clearTimeout:i=>timers.delete(i),setInterval:schedule(intervals),clearInterval:i=>intervals.delete(i)});
  page.setData=function(data){ Object.assign(this.data,structuredClone(data)); };
  page.onLoad(); await page.onShow(); page.changeSeat({detail:{value:2+POS.indexOf(pos)}}); if(start) page.start();
  return {p:page,calls,timers,intervals,state,reconnect:()=>network({isConnected:true}),runAI(){ const [i,{fn}]=[...timers].find(([,v])=>v.delay===300); timers.delete(i); fn(); return calls.at(-1); },
    tick(n){state.now+=n; [...intervals.values()].forEach(({fn})=>fn());},play(action){page.play(tap({turn:page.data.turn,action}));},
    stop(){page.stop(tap({hand:page.hand.handId}));},resign(){page.earlyExit(tap({hand:page.hand.handId}));}};
}

test('native play: timer, private prompts, fold spectates, independent delayed coach, rationale toggle, save and next',async()=>{
  const m=await mount(), {p,calls}=m; const initialTurn=p.data.turn;
  m.tick(2500); assert.equal(p.data.seconds,28); assert.equal(p.data.table.filter(s=>s.cards!=='暗牌').length,1);
  m.play('fold'); p.play(tap({turn:initialTurn,action:'call'})); assert.equal(p.hand.actions.length,1);
  assert.match(p.data.status,/旁观/); assert.equal(p.data.seconds,30); const coach=calls[0];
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
  const m=await mount('bb'), {p}=m; const first=m.runAI(), oldId=p.hand.handId, oldTurn=p.data.turn;
  p.onHide(); assert.equal(m.intervals.size,0); assert.equal(m.timers.size,0); await p.onShow(); const resumed=m.runAI();
  assert.notEqual(p.data.turn,oldTurn); assert.equal(resumed,first); assert.equal(m.calls.length,1);
  const old = p.hand; assert.equal(old.handId,oldId); m.resign(); assert.notEqual(old,p.hand); assert.ok(old.result); assert.equal(old.result.actions.length,0); await valid(old);
  const firstSave=m.calls.find(c=>c.route==='save'); resumed.reject(Error('stale')); await flush(); assert.equal(p.hand.actions.length,0);
  const third=m.runAI(), paused=p.hand; m.stop(); assert.equal(m.intervals.size,0); third.resolve({action:'allin'}); await flush();
  assert.equal(paused.result,null); assert.equal(paused.actions.length,0); assert.equal(p.data.stats.hands,1);
  p.start(); m.resign(); const lastSave=m.calls.filter(c=>c.route==='save').at(-1); lastSave.resolve({saved:true}); await flush();
  firstSave.reject(Error('old save')); await flush(); assert.match(p.data.lastSave,/已保存/);
  const last=m.runAI(); p.onUnload(); last.reject(Error('offline')); await flush(); assert.equal(p.hand,null); assert.equal(m.timers.size,0);
});

test('one paid decision survives repeated backgrounding without acting while hidden',async()=>{
  const m=await mount('bb'), {p}=m, request=m.runAI();
  p.onHide(); await p.onShow(); m.runAI(); p.onHide(); request.resolve({action:'call',rationale:'same result'}); await flush();
  assert.equal(p.hand.actions.length,0); await p.onShow(); m.runAI(); await flush();
  assert.equal(m.calls.length,1); assert.equal(p.hand.actions.length,1); assert.equal(p.hand.actions[0].requestId,request.input.requestId); p.onUnload();
});

test('late coach cannot overwrite new hand; explicit local decisions and coach fallback',async()=>{
  const m=await mount(),{p}=m; m.play('call'); const coach=m.calls[0]; const d=m.runAI();
  coach.reject(Error('当前为离线模式')); d.reject(Error('今日 AI 调用额度已用完')); await flush();
  assert.match(p.data.coachRows[0].text,/本地点评（离线模式）/); assert.match(p.data.rows[1].source,/本地策略（今日额度已用完）/);
  assert.ok(!p.hand.actions[1].requestId); assert.equal(p.hand.actions[1].action,'raise');
  m.stop(); p.start(); m.play('call'); const delayed=m.calls.at(-1); p.onHide(); await p.onShow(); delayed.resolve({comment:'STALE COACH'}); await flush();
  assert.ok(!JSON.stringify(p.data).includes('STALE COACH')); assert.equal(p.data.coachRows[0].pending,false);
  m.stop(); p.start(); m.play('call'); const stale=m.calls.at(-1); m.resign(); stale.resolve({comment:'WRONG HAND'}); await flush();
  assert.ok(!JSON.stringify(p.data).includes('WRONG HAND')); p.onUnload();
});

test('portrait table keeps hero at the bottom and blind badges on their real positions',async()=>{
  for (const pos of POS) {
    const {p}=await mount(pos), seats=p.data.table;
    assert.equal(new Set(seats.map(s=>s.slot)).size,6);
    assert.equal(seats.find(s=>s.slot===0).pos,pos);
    assert.equal(seats.find(s=>s.badge==='小盲').pos,'sb');
    assert.equal(seats.find(s=>s.badge==='大盲').pos,'bb');
    assert.ok(seats.filter(s=>s.slot!==0).every(s=>s.cards==='暗牌'));
    p.onUnload();
  }
});

test('bet dock previews amounts within legal bounds and submits only on confirmation',async()=>{
  const m=await mount(), {p}=m, turn=p.data.turn;
  const adjust=options=>p.adjustBet(tap({turn,...options}));
  adjust({pot:0.3});assert.equal(p.data.betTotal,2);
  adjust({pot:'all'});assert.equal(p.data.betTotal,100);
  adjust({scale:3});assert.equal(p.data.betTotal,100);
  adjust({scale:0});assert.equal(p.data.betTotal,33.3);
  adjust({pot:1});adjust({scale:2});assert.equal(p.data.betTotal,5);
  assert.equal(p.hand.actions.length,0);m.play('size');
  assert.deepEqual(moveOnly(p.hand.actions[0]),{action:'raise',amount:5});
  adjust({pot:'all'});assert.equal(p.data.betTotal,0);p.onUnload();
});

test('hero sizing selects street total, prevents stale double tap, and survives coach updates',async()=>{
  const m=await mount(), {p}=m; const turn=p.data.turn;
  m.play('size'); assert.equal(p.hand.actions.length,0);
  p.selectSize({...tap({turn}), detail:{value:'2'}}); m.play('size');
  assert.deepEqual(moveOnly(p.hand.actions[0]),{action:'raise',amount:2.5}); assert.equal(p.hand.pot,4);
  p.play(tap({turn,action:'fold'})); assert.equal(p.hand.actions.length,1); p.onUnload();
});

test('hero deadline uses the single 60s card once per hand; cold resume does not restart it',async()=>{
  const state=bridge(), m=await mount('utg',state); const id=m.p.hand.handId;
  assert.equal(m.p.data.seconds,30); const first=state.cache.get(state.tag).deadline;
  m.tick(30000); assert.equal(m.p.data.seconds,60); assert.equal(m.p.data.timeCardUsed,true);
  assert.equal(state.cache.get(state.tag).deadline,first+60000); m.p.onUnload();
  state.now+=59999; const n=await mount('utg',state,false);
  assert.equal(n.p.hand.handId,id); assert.equal(n.p.data.seconds,1);
  const staleClock=[...n.intervals.values()][0].fn; state.now+=1;
  n.play('call'); // A late tap, even if native timers have not fired yet, must lose to the deadline.
  assert.deepEqual(moveOnly(n.p.hand.actions[0]),{action:'fold',amount:0}); staleClock();
  assert.equal(n.p.hand.actions.length,1); assert.equal(n.p.hand.turnSeq,2); assert.equal(n.p.data.seconds,30);
  assert.equal(state.cache.get(state.tag).actions.length,1); assert.equal(n.calls.length,0); n.p.onUnload();
});

test('subsequent hero turns do not receive another card, and check instead of folding when free',async()=>{
  const state=bridge(), h=rig({heroPos:'sb'}); while(h.street!=='flop') move(h);
  h.timeCardUsed=true; h.turnSeq=h.actions.length+1; h.deadline=state.now+30000; h.pendingRequestId=null; state.cache.set(state.tag,h);
  const m=await mount('utg',state,false); assert.equal(m.p.data.call,0); m.p.onHide();
  state.now+=46000; await m.p.onShow(); assert.equal(m.p.hand.actions.at(-1).action,'check');
  assert.equal(m.p.hand.actor,'bb'); assert.equal(m.p.data.seconds,30); m.p.onUnload();
});

test('cold restart resends identical decision ID and late paid reply cannot beat local timeout',async()=>{
  const state=bridge(), m=await mount('bb',state); const first=m.runAI();
  assert.equal(state.cache.get(state.tag).pendingRequestId,first.input.requestId);
  m.p.onUnload(); state.now+=25000; const n=await mount('bb',state,false); assert.equal(n.p.data.seconds,5);
  const retry=n.runAI(); assert.deepEqual(structuredClone(retry.input),structuredClone(first.input));
  const stale=[...n.timers.values()][0].fn; state.now+=5000; retry.resolve({action:'fold',rationale:'too late'}); await flush();
  const step=n.p.hand.actions[0]; assert.match(step.source,/本地策略（30 秒超时）/); assert.ok(!step.requestId);
  stale(); first.resolve({action:'allin'}); await flush(); assert.equal(n.p.hand.actions.length,1);
  assert.ok(!JSON.stringify(n.p.data).includes('too late')); n.p.onUnload();
});

test('already-submitted decisions poll the original request only until the actor deadline',async()=>{
  const m=await mount('bb'), {p,state}=m; const first=m.runAI();
  first.reject(Error('此请求已提交，请稍后用原请求编号重试，或使用离线模式。')); await flush();
  assert.equal(p.hand.actions.length,0); const poll=[...m.timers.values()].find(v=>v.delay===2000).fn;
  state.now+=2000; poll(); const retry=m.calls.at(-1); assert.deepEqual(retry.input,first.input);
  m.tick(28000); assert.match(p.hand.actions[0].source,/30 秒超时/);
  retry.resolve({action:'allin'}); await flush(); assert.equal(p.hand.actions.length,1); p.onUnload();
});

test('expired AI on reconnect immediately plays locally without starting a paid request',async()=>{
  const m=await mount('bb'); m.p.onHide(); m.tick(3600000); await m.p.onShow();
  assert.equal(m.calls.length,0); assert.match(m.p.hand.actions[0].source,/30 秒超时/);
  assert.equal(m.p.hand.actions.length,1); assert.equal(m.p.hand.deadline,m.state.now+30000); m.p.onUnload();
});

test('guest play is explicit, strictly local, and never exported on login',async()=>{
  const state=bridge(); state.tag=''; const m=await mount('utg',state); const {p}=m;
  assert.equal(p.data.mode,'guest'); assert.equal(p.hand,null); assert.equal(state.events.length,0);
  p.useOffline(); p.start(); const id=p.hand.handId; m.play('call'); assert.match(p.data.coachRows[0].text,/离线/);
  m.runAI(); assert.match(p.hand.actions.at(-1).source,/离线/); m.resign(); assert.equal(p.data.stats.hands,1);
  p.onHide(); await p.onShow(); assert.equal(p.data.mode,'offline'); assert.equal(state.events.length,0);
  p.onHide(); state.tag='account-b'; await p.onShow(); assert.equal(p.hand,null); assert.equal(p.data.stats.hands,0);
  assert.deepEqual(state.events,[['open','account-b']]); p.start(); assert.notEqual(p.hand.handId,id); p.onUnload();
});

test('account switch hides prior cards while auth is pending and fences writes, replies and old timers',async()=>{
  const m=await mount('utg'), {p,state}=m; m.play('call'); const coach=m.calls[0], request=m.runAI(), stale=[...m.intervals.values()][0].fn;
  p.onHide(); state.tag='account-b'; let release; state.authGate=new Promise(resolve=>{release=resolve;});
  const connecting=p.onShow(); assert.equal(p.data.table.length,0); assert.equal(p.data.mode,'loading'); p.start();
  stale(); request.resolve({action:'call'}); coach.resolve({comment:'wrong owner'}); await flush();
  release(); await connecting; assert.equal(p.hand,null); assert.equal(p.data.lastSave,''); assert.equal(p.data.stats.hands,0);
  assert.deepEqual(state.events.filter(e=>e[1]===state.tag),[['open','account-b']]);
  p.start(); state.tag='account-c'; m.play('call'); assert.equal(p.data.mode,'blocked'); assert.equal(p.data.table.length,0);
  assert.deepEqual(state.events.filter(e=>e[1]===state.tag),[]); p.onUnload();
});

test('unknown cloud baseline and concurrent revision conflict prevent new play until reconnect',async()=>{
  const state=bridge(); state.openError=Error('无网络且未取得基线'); const m=await mount('utg',state),{p}=m;
  assert.equal(p.data.mode,'blocked'); assert.equal(p.hand,null); p.useOffline(); p.start(); assert.equal(state.cache.size,0);
  state.openError=null; await p.connect(); p.start(); const before=state.cache.get(state.tag);
  state.writeError=Object.assign(Error('版本冲突'),{status:409}); m.play('call'); await flush(); assert.equal(p.data.mode,'blocked');
  assert.equal(m.timers.size,0); assert.equal(m.intervals.size,0); assert.equal(p.data.hasHand,false);
  state.writeError=null; m.reconnect(); await flush(); assert.equal(p.data.mode,'online'); assert.deepEqual(p.hand,before); p.onUnload();
});

test('settlement enqueues for verified owner before clear or next hand; failed enqueue retains playable checkpoint',async()=>{
  const m=await mount('utg'), {p,state}=m, tag=state.tag, id=p.hand.handId, before=state.cache.get(tag);
  state.archiveError=true; m.resign(); assert.equal(p.hand.handId,id); assert.ok(p.hand.result); assert.equal(p.data.stats.hands,0);
  assert.deepEqual(state.cache.get(tag),before); assert.equal(p.data.archivePending,true); assert.equal(m.calls.length,0);
  state.archiveError=false; p.start(); assert.deepEqual(state.events.slice(-4),[['enqueue',tag,id],['clear',tag,id],['save',tag,id],['write',tag,p.hand.handId]]);
  assert.notEqual(p.hand.handId,id); assert.equal(p.data.stats.hands,1); m.stop(); assert.equal(state.cache.get(tag),null); p.onUnload();
});
