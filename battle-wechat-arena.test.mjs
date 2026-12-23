import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import arena from './wechat/miniprogram/lib/arena.js';
import {sizes} from './wechat/miniprogram/lib/table.js';
import cards from './wechat/miniprogram/lib/cards.js';
import strategy from './wechat/miniprogram/lib/arena-policy.js';
import {handleHistory} from './battle-history-api.mjs';
import {isHistoryId} from './battle-history.mjs';
import {handStats} from './battle-stats.mjs';

const {POS, STACKS, chooseSeat, createHand, act, quickFold, resign, limits, perspective} = arena;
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

test('normal player fold records a real decision and deals the remaining streets to live opponents',async()=>{
  const h=rig();move(h,'raise',3);move(h,'raise',8);move(h);
  for(let i=0;i<3;i++) move(h,'fold');
  const step=act(h,h.heroPos,{action:'fold'},'玩家');
  assert.equal(step.pos,'utg');assert.equal(step.action,'fold');assert.equal(step.source,'玩家');
  assert.equal(h.seats.find(s=>s.pos==='utg').folded,true);
  assert.equal(h.result,null);assert.equal(h.street,'flop');assert.equal(h.actor,'hj');
  for(let i=0;i<6;i++) move(h,'check');
  assert.equal(h.result.reason,'showdown');assert.deepEqual(h.result.winners,['hj']);
  assert.deepEqual(handStats(h.result).foldToThreeBet,{hits:1,opportunities:1});await valid(h);
});

async function assertQuickFold(h,winner,net) {
  const {pot,deck,board,actions}=structuredClone(h);
  const stacks=Object.fromEntries(h.seats.map(s=>[s.pos,s.stack]));
  quickFold(h);
  assert.equal(arena.QUICK_FOLD,'快捷弃牌并开始下一局');assert.equal(h.result.reason,arena.QUICK_FOLD);
  assert.equal(h.seats.find(s=>s.pos===h.heroPos).folded,true);
  assert.deepEqual(h.actions,actions);assert.deepEqual(h.result.actions,actions);
  assert.equal(h.actor,null);assert.deepEqual(h.deck,deck);assert.deepEqual(h.result.board,board);
  assert.deepEqual(h.result.winners,[winner]);assert.deepEqual(h.result.payouts,{[winner]:pot});
  assert.equal(h.result.pot,pot);assert.deepEqual(h.result.pots.map(p=>p.amount),[pot]);
  assert.ok(h.result.pots[0].eligible.includes(winner));assert.equal(h.result.net,net);
  for(const s of h.seats) assert.equal(s.stack,arena.bb(stacks[s.pos]+(s.pos===winner ? pot : 0)));
  await valid(h);
}

test('quick fold without an opposing raise prefers BB, else skips folded seats clockwise',async()=>{
  const h=rig({heroPos:'sb'});move(h);move(h);await assertQuickFold(h,'bb',-0.5);
  const blind=rig({heroPos:'bb'});move(blind,'fold');move(blind,'fold');move(blind);
  await assertQuickFold(blind,'co',-1);
  // Only the hero raised; BB folded. SB is acting but UTG is the first live seat left of BB.
  const button=rig({heroPos:'btn'});move(button);move(button,'fold');move(button);move(button,'raise',3);
  move(button);move(button,'fold');move(button);move(button);
  assert.equal(button.actor,'sb');await assertQuickFold(button,'utg',-3);
});

for(const aggression of ['raise','allin']) test(`quick fold pays the last ${aggression}, not a subsequent capped all-in call`,async()=>{
  const h=rig({stacks:{utg:100,hj:20,co:5,btn:100,sb:100,bb:100}});
  move(h,'raise',3);assert.equal(move(h,aggression,8).action,aggression);
  assert.deepEqual(moveOnly(move(h,'allin')),{action:'call',amount:5});
  await assertQuickFold(h,'hj',-3);
});

test('quick fold follows a prior-street raise, skipping the hero and a folded reraiser',async()=>{
  const h=rig({heroPos:'co'});move(h,'raise',3);move(h,'raise',8);move(h,'raise',16);
  move(h);move(h,'fold');move(h,'fold');move(h);move(h,'fold');
  assert.equal(h.street,'flop');await assertQuickFold(h,'utg',-16);
});

test('a flop lead supersedes the preflop aggressor on quick fold',async()=>{
  const h=rig({heroPos:'bb'});move(h,'raise',3);for(let i=0;i<5;i++) move(h);
  assert.equal(h.street,'flop');assert.equal(move(h,'bet',6).pos,'sb');
  await assertQuickFold(h,'sb',-3);
});

test('early resign does not draw or use side pots: hero excluded, strongest current live hand wins',async()=>{
  const h=rig({heroPos:'utg',holes:{co:['Kd','Kh']}}); const deck=h.deck.slice(); resign(h);
  assert.deepEqual(h.deck,deck); assert.equal(h.result.actions.length,0); assert.equal(h.result.reason,arena.RESIGN);
  assert.deepEqual(h.result.payouts,{hj:0.8,co:0.7}); assert.equal(h.result.board.length,0); await valid(h);
  const h2=rig({heroPos:'utg',holes:{co:['Kd','Kh']},board:['Qh','4s','4h','9d','Jc']});
  move(h2,'raise',5); move(h2,'fold'); for(let i=0;i<4;i++) move(h2);
  assert.equal(h2.actor,'sb'); move(h2,'bet',20); const pot=h2.pot, cardsLeft=h2.deck.length;
  resign(h2); assert.deepEqual(h2.result.winners,['sb']); assert.equal(h2.result.payouts.sb,pot);
  assert.deepEqual(h2.result.board,['Qh','4s','4h']); assert.deepEqual(h2.deck.length,cardsLeft); assert.equal(h2.result.net,-5); await valid(h2);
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

// Exercise the native page against delayed, redacted server replies. Online tests have no dealer, storage or AI bridge.
const pageUrl=new URL('./wechat/miniprogram/pages/arena/index.js',import.meta.url);
const nativeRequire=createRequire(pageUrl), pageCode=readFileSync(pageUrl,'utf8');
const tap = dataset => ({currentTarget:{dataset}});
const flush = () => new Promise(resolve=>setImmediate(resolve));
const view = (version,h,deadline=40000) => {
  if (!h) return {version,hand:null};
  const {deck,initial,...hand}=structuredClone(h);
  hand.seats.forEach(s=>{ if(s.pos!==h.heroPos) s.holeCards=[]; });
  if(hand.result) for(const key of ['actions','seats','initial']) delete hand.result[key];
  hand.deadline=deadline; return {version,hand};
};
const fields = {'table-get':[], 'table-resume':['handId'], 'table-start':['stack','seatMode'], 'table-act':['handId','action','amount'], 'table-end':['handId'], 'table-next':['handId'], 'table-quick-fold':['handId']};
function mount(tag='owner-a',onDeal=()=>{}) {
  let p, network, modal, id=0; const calls=[],timers=new Map(),intervals=new Map(),ids=new Set(), state={now:10000,tag};
  const schedule = bucket => (fn,delay) => {bucket.set(++id,{fn,delay});return id;};
  const service = {ready:()=>true,currentTag:()=>state.tag,async session(refresh){assert.equal(refresh,true); if(!state.tag) throw Error('未登录');return state.tag;},
    api(route,input,owner){
      assert.ok(state.tag); assert.equal(owner,state.tag); assert.ok(route in fields);
      if(route==='table-get' && input.activeOnly) assert.deepEqual(Object.entries(input),[['activeOnly',true]]);
      else assert.deepEqual(Object.keys(input).sort(),[...fields[route],...(route==='table-get'?[]:['version','requestId'])].sort());
      if(route!=='table-get') {assert.ok(isHistoryId(input.requestId));assert.ok(!ids.has(input.requestId));ids.add(input.requestId);}
      return new Promise((resolve,reject)=>calls.push({route,input,owner,resolve,reject}));
    }};
  vm.runInNewContext(pageCode,{Page:obj=>{p=obj;},wx:{onNetworkStatusChange:fn=>{network=fn;},offNetworkStatusChange:()=>{network=null;},showModal:opts=>{modal=opts;}},Date:{now:()=>state.now,parse:Date.parse},
    require:path=>{ if(path.endsWith('/service')) return service;
      if(path.endsWith('/table') || path.endsWith('/suit-text')) return nativeRequire(path);
      assert.equal(p.data.mode,'offline',`online page loaded ${path}`);
      if(path.endsWith('/arena')) return {...arena,createHand:opts=>{onDeal(p);return rig(opts);}};
      assert.ok(['/cards','/arena-policy'].some(s=>path.endsWith(s)));return nativeRequire(path); },
    setTimeout:schedule(timers),clearTimeout:i=>timers.delete(i),setInterval:schedule(intervals),clearInterval:i=>intervals.delete(i)});
  p.setData=function(data){Object.assign(this.data,structuredClone(data));};p.onLoad();
  return {p,state,calls,timers,intervals,network:b=>network({isConnected:b}),modal:()=>modal,
    async show(baseline){
      const connect=p.onShow();await flush();
      if(state.tag){
        assert.equal(calls.at(-1).route,'table-get');assert.equal(calls.at(-1).input.activeOnly,true);calls.at(-1).resolve(baseline);
        if (baseline.hand && !baseline.hand.result) {
          await flush();const resume=calls.at(-1);
          assert.equal(resume.route,'table-resume');assert.equal(resume.input.version,baseline.version);assert.equal(resume.input.handId,baseline.hand.handId);
          assert.equal(p.data.active,false);assert.equal(timers.size+intervals.size,0);resume.resolve(baseline);
        }
      }
      await connect;
    },
    respond:async(route,response)=>{assert.equal(calls.at(-1).route,route);calls.at(-1).resolve(response);await flush();},
    quick:(hand=p.data.handId)=>p.quickFold(tap({hand})),routes:()=>calls.map(c=>c.route),
    play:action=>p.play(tap({turn:p.data.turn,action})),end:()=>p.earlyExit(tap({hand:p.data.handId})),stop:()=>p.stop(tap({hand:p.data.handId})),
    think(){const [i,t]=[...timers][0];timers.delete(i);t.fn();},tick(n){state.now+=n;[...intervals.values()].forEach(({fn})=>fn());}};
}

test('avatar labels identify only the hero and live blind seats',async()=>{
  const m=mount(), {p}=m, preview=Array.from(p.data.previewSeats);
  assert.deepEqual(preview.map(s=>s.slot),[0,1,2,3,4,5]);
  assert.equal(new Set(preview.map(s=>s.pos)).size,6);
  assert.ok(preview.every(s=>!s.label && !s.badge));
  const h=rig({heroPos:'bb'});await m.show(view('a',h));
  assert.equal(p.data.table.find(s=>s.slot===0).badge,'大盲');
  assert.deepEqual(p.data.table.filter(s=>s.badge).map(s=>[s.pos,s.badge]).sort(),[['bb','大盲'],['sb','小盲']]);
  const wxml=readFileSync(new URL('index.wxml',pageUrl),'utf8');
  const seats=wxml.slice(wxml.indexOf('<view wx:for="{{hasHand ? table : previewSeats}}'),wxml.indexOf('<view class="dock">'));
  assert.match(seats,/<view wx:if="{{item.slot === 0}}" class="name">你<\/view>/);
  assert.doesNotMatch(seats,/item\.(?:pos|label|name)\b|机器人/);
  assert.match(seats,/aria-label="{{item.slot === 0 \? '你' : \(item.badge \|\| '对手'\)}}本街累计/);
  p.onUnload();
});

test('board and visible hole cards preserve deal order, short ranks and suit ink',async()=>{
  const m=mount(),{p}=m,h=rig({holes:{utg:['Th','As']}});
  await m.show(view('pre',h));
  assert.deepEqual(p.data.community,[]);
  assert.deepEqual(p.data.table.find(s=>s.slot===0).cards,[{text:'T♥',tone:'red'},{text:'A♠',tone:'black'}]);
  while(h.street!=='river') move(h);
  p.accept(view('river',h));
  assert.deepEqual(p.data.community,[{text:'2♦',tone:'red'},{text:'3♠',tone:'black'},
    {text:'7♥',tone:'red'},{text:'9♦',tone:'red'},{text:'J♣',tone:'black'}]);
  while(!h.result) move(h,'check');
  // Even a settlement response containing private cards must not reveal online opponents.
  p.accept({version:'end',hand:h});
  assert.deepEqual(p.data.table.filter(s=>s.cards.length).map(s=>s.pos),[h.heroPos]);
  p.onUnload();
});

test('Check follows the last confirmed action, including a check that closes the street',async()=>{
  const m=mount(),{p}=m,h=rig({heroPos:'bb'});
  const checked=()=>p.data.table.filter(s=>s.checked).map(s=>s.pos);
  while(h.actor!=='bb') move(h);
  await m.show(view('a',h));m.play('check');assert.deepEqual(checked(),[]);
  move(h,'check');await m.respond('table-act',view('b',h));
  assert.equal(h.street,'flop');assert.deepEqual(checked(),['bb']);
  m.think();move(h,'check');await m.respond('table-next',view('c',h));assert.deepEqual(checked(),['sb']);
  p.adjustBet(tap({turn:p.data.turn,pot:1}));m.play('size');assert.deepEqual(checked(),['sb']);
  move(h,'bet',p.data.betTotal);await m.respond('table-act',view('d',h));assert.deepEqual(checked(),[]);
  p.onUnload();
});

function assertSizing(p,amount) {
  const {betTotal,sizeIndex,sizeChoices,sizeMenu}=p.data;
  assert.equal(betTotal,amount);
  assert.equal(sizeIndex,sizeChoices.findIndex(s=>s.amount===amount));
  assert.equal(sizeMenu[sizeIndex+1],sizeIndex<0?'选择本街总额':sizeChoices[sizeIndex].label);
}

test('online sizing follows the hero turn, not clock ticks or cancelled stop dialogs',async()=>{
  const m=mount(),{p,calls}=m,h=rig({heroPos:'sb'});
  await m.show(view('a',h));assertSizing(p,0);
  move(h,'fold');for(let i=0;i<3;i++) move(h);
  m.think();await m.respond('table-next',view('b',h));assertSizing(p,2.5);
  p.selectSize({...tap({turn:p.data.turn}),detail:{value:0}});m.tick(1000);assertSizing(p,0);
  p.adjustBet(tap({turn:p.data.turn,pot:0.7}));m.tick(1000);assertSizing(p,4.2);
  m.stop();m.modal().success({confirm:false});assertSizing(p,4.2);
  m.play('call');move(h);await m.respond('table-act',view('c',h));assertSizing(p,0);
  move(h,'check');m.think();await m.respond('table-next',view('d',h));
  assert.equal(h.street,'flop');assert.ok(sizes(h).some(s=>s.amount===2.5));assertSizing(p,0);
  m.play('size');assert.equal(calls.length,5);p.onUnload();
});

test('facing an open leaves sizing unset rather than selecting a higher legal raise',async()=>{
  const m=mount(),{p}=m,h=rig({heroPos:'hj'});move(h,'raise',3);
  await m.show(view('a',h));assert.ok(p.data.sizeChoices[0].amount>2.5);assertSizing(p,0);
  m.play('size');assert.equal(m.calls.length,2);p.onUnload();
});

test('offline open preselects the legal total without acting and clears on settlement',async()=>{
  const m=mount(''),{p}=m;await m.show();p.useOffline();p.changeSeat({detail:{value:2}});p.start();
  m.tick(1000);assertSizing(p,2.5);assert.equal(p.hand.actions.length,0);
  m.play('size');assert.deepEqual(moveOnly(p.hand.actions[0]),{action:'raise',amount:2.5});assertSizing(p,0);
  m.end();assertSizing(p,2.5);m.stop();m.modal().success({confirm:true});
  assert.equal(p.data.settled,true);assertSizing(p,0);assert.deepEqual(m.calls,[]);
  assert.ok(p.data.table.every(s=>s.cards.length===2));
  assert.deepEqual(p.data.table.find(s=>s.pos==='bb').cards,[{text:'2♥',tone:'red'},{text:'5♥',tone:'red'}]);
  p.onUnload();
});

test('online start and size use only commands, public limits, deadlines and server chips',async()=>{
  for(const [i,seatMode] of ['random','sequential',...POS].entries()) {
    const m=mount(), {p,calls}=m;await m.show(view('',null));
    p.changeSeat({detail:{value:i}});p.changeStack({detail:{value:2}});p.start();p.start();
    assert.equal(calls.length,2);assert.equal(calls[1].input.version,'');assert.equal(calls[1].input.seatMode,seatMode);assert.equal(calls[1].input.stack,50);assert.equal(p.hand,null);
    const h=rig({heroPos:POS.includes(seatMode)?seatMode:'utg',stack:50});await m.respond('table-start',view('v1',h));
    assert.equal(p.data.table.find(s=>s.slot===0).pos,h.heroPos);assert.deepEqual(p.data.table.filter(s=>s.cards.length).map(s=>s.pos),[h.heroPos]);
    assert.equal(p.data.table.find(s=>s.badge==='大盲').pos,'bb');assert.equal(p.data.table.find(s=>s.badge==='小盲').pos,'sb');
    if(h.heroPos==='utg') {
      const turn=p.data.turn;assertSizing(p,2.5);m.tick(2500);assert.equal(p.data.seconds,28);assert.equal(calls.length,2);
      const adjust=opts=>p.adjustBet(tap({turn,...opts}));adjust({pot:0.3});assert.equal(p.data.betTotal,2);
      adjust({pot:'all'});assert.equal(p.data.betTotal,50);adjust({pot:1});adjust({scale:2});assert.equal(p.data.betTotal,5);
      p.selectSize({...tap({turn}),detail:{value:'2'}});m.play('size');m.play('fold');assert.equal(calls.length,3);
      assert.deepEqual(moveOnly(calls.at(-1).input),{action:'raise',amount:2.5});assert.equal(calls.at(-1).input.version,'v1');
      assert.equal(calls.at(-1).input.handId,h.handId);assert.equal(p.hand.pot,1.5);
      move(h,'raise',2.5);await m.respond('table-act',view('v2',h));p.play(tap({turn,action:'call'}));assert.equal(p.hand.pot,4);assert.equal(calls.length,3);
    }
    p.onUnload();assert.equal(m.timers.size+m.intervals.size,0);
  }
});

test('one next per bot/expired hero; no local time card, timeout, opponent rationale or showdown fabrication',async()=>{
  const m=mount(),{p,calls}=m,h=rig();await m.show(view('a',h));m.tick(30000);m.play('call');
  assert.equal(calls.length,3);assert.equal(p.hand.timeCardUsed,false);assert.equal(p.hand.actions.length,0);
  h.timeCardUsed=true;await m.respond('table-next',view('b',h,100000));assert.equal(p.data.seconds,60);
  m.state.now=100001;m.play('call');assert.equal(calls.at(-1).input.version,'b');assert.equal(calls.at(-1).route,'table-next');
  move(h,'fold');await m.respond('table-next',view('c',h,130000));assert.equal(p.data.status,'你已弃牌，旁观中。对手行动中…');
  const stale=[...m.intervals.values()][0].fn;m.think();assert.equal(p.data.status,'对手行动中…');stale();assert.equal(calls.length,5);assert.equal(calls.at(-1).input.handId,h.handId);
  move(h,'fold').rationale='PRIVATE';await m.respond('table-next',view('d',h,130000));p.toggle(tap({hand:h.handId,seq:2}));
  assert.ok(!p.data.rows[1].hasNote);assert.ok(!JSON.stringify(p.data).includes('PRIVATE'));
  m.think();while(!h.result)move(h,'fold');await m.respond('table-next',view('e',h));
  assert.equal(m.timers.size,1);assert.equal(m.intervals.size,0);assert.equal(p.data.settled,true);assert.deepEqual(p.data.table.filter(s=>s.cards.length).map(s=>s.pos),[h.heroPos]);
  assert.equal(p.data.stats.hands,1);assert.ok(p.data.replayUrl.includes(h.handId));
  const oldTap=tap({turn:p.data.turn});p.onHide();const entry=p.onShow();await flush();await m.respond('table-get',view('e',null));
  await entry;p.start(oldTap);assert.equal(calls.at(-1).route,'table-get');p.start(tap({turn:p.data.turn}));assert.equal(calls.at(-1).input.version,'e');
  await m.respond('table-start',view('f',rig()));await entry;
  assert.equal(p.data.stats.hands,1);assert.equal(p.data.active,true);assert.notEqual(p.hand.handId,h.handId);p.onUnload();
});

test('fold controls submit a turn action or a hand-scoped quick fold',()=>{
  const wxml=readFileSync(new URL('index.wxml',pageUrl),'utf8');
  const buttons=wxml.match(/<button\b[^>]*>/g);
  assert.ok(buttons.some(b=>b.includes('bindtap="play"') && b.includes('data-action="fold"') && b.includes('data-turn="{{turn}}"')));
  assert.ok(buttons.some(b=>b.includes('bindtap="quickFold"') && b.includes('data-hand="{{handId}}"') && !b.includes('disabled="{{busy}}"')));
});

for(const terminal of [false,true]) test(`normal online fold stays on the ${terminal?'settled':'active'} hand`,async()=>{
  const m=mount(),{p,calls}=m,h=rig({heroPos:'bb'});move(h,'raise',3);
  for(let i=0;i<4;i++) move(h,i===0 && !terminal?'call':'fold');
  await m.show(view('active',h));const turn=p.data.turn;
  const playing=m.play('fold');m.play('fold');
  assert.deepEqual(m.routes(),['table-get','table-resume','table-act']);
  const {input}=calls.at(-1);assert.equal(input.version,'active');assert.equal(input.handId,h.handId);assert.equal(input.action,'fold');
  act(h,h.heroPos,{action:'fold'},'玩家');await m.respond('table-act',view('folded',h));
  p.play(tap({turn,action:'fold'}));assert.deepEqual(m.routes(),['table-get','table-resume','table-act']);await playing;
  assert.equal(p.data.handId,h.handId);assert.equal(p.data.settled,terminal);assert.equal(p.data.stats.hands,Number(terminal));
  assert.equal(p.hand.actions.at(-1).source,'玩家');assert.equal(m.timers.size,1);assert.equal(p.data.autoNext,terminal);p.onUnload();
});

for(const late of ['success','409']) test(`quick fold bypasses an in-flight next; late poll ${late} cannot take over`,async()=>{
  const m=mount(),{p,calls}=m,h=rig({heroPos:'sb'});await m.show(view('a',h));
  const active=view('stale',h);m.think();const poll=calls.at(-1);
  m.quick('obsolete');assert.deepEqual(m.routes(),['table-get','table-resume','table-next']);
  const playing=m.quick();m.quick();await flush();
  assert.deepEqual(m.routes(),['table-get','table-resume','table-next','table-quick-fold']);
  const {input}=calls.at(-1);assert.equal(input.handId,h.handId);assert.equal(input.version,'a');
  assert.equal(p.data.stats.hands,0);assert.equal(p.hand.result,null);
  quickFold(h);await m.respond('table-quick-fold',view('settled',h));m.quick(h.handId);
  assert.deepEqual(m.routes(),['table-get','table-resume','table-next','table-quick-fold','table-start']);
  assert.equal(calls.at(-1).input.version,'settled');const next=rig();await m.respond('table-start',view('b',next));
  if(late==='success') poll.resolve(active);else poll.reject(Object.assign(Error('stale poll'),{status:409}));
  await flush();m.quick(h.handId);await playing;
  assert.equal(calls.length,5);assert.equal(p.data.mode,'online');assert.equal(p.data.active,true);
  assert.equal(p.hand.handId,next.handId);assert.equal(p.version,'b');assert.equal(p.data.stats.hands,1);assert.equal(p.data.stats.net,-0.5);p.onUnload();
});

for(const reply of ['active','other reason','other hand','hidden']) test(`quick fold cannot start on ${reply} acknowledgement`,async()=>{
  const m=mount(),{p}=m,h=rig();await m.show(view('a',h));const playing=m.quick();
  const confirmed=reply==='other hand'?rig():h;
  if(reply==='hidden') p.onHide();
  if(reply==='other reason') resign(confirmed);else if(reply!=='active') quickFold(confirmed);
  await m.respond('table-quick-fold',view('ack',confirmed));
  assert.deepEqual(m.routes(),['table-get','table-resume','table-quick-fold']);await playing;p.onUnload();
});

for(const same of [true,false]) test(`409 on quick fold refreshes and ${same?'retries the same hand':'leaves a newer hand alone'}`,async()=>{
  const m=mount(),{p,calls}=m,h=rig({heroPos:'bb'});await m.show(view('a',h));
  m.think();const poll=calls.at(-1);assert.equal(poll.route,'table-next');
  const playing=m.quick();assert.equal(calls.at(-1).route,'table-quick-fold');
  calls.at(-1).reject(Object.assign(Error('版本冲突'),{status:409}));await flush();
  assert.equal(calls.at(-1).route,'table-get');assert.deepEqual(Object.keys(calls.at(-1).input),[]);
  move(h,'raise',3);poll.resolve(view('b',h));await flush();m.quick(h.handId);
  const current=same?h:rig();await m.respond('table-get',view('fresh',current));
  const expected=['table-get','table-resume','table-next','table-quick-fold','table-get'];
  if(same) {
    assert.deepEqual(m.routes(),[...expected,'table-quick-fold']);const {input}=calls.at(-1);
    assert.equal(input.version,'fresh');assert.equal(input.handId,h.handId);
    quickFold(h);await m.respond('table-quick-fold',view('c',h));assert.equal(calls.at(-1).input.version,'c');
    await m.respond('table-start',view('d',rig()));expected.push('table-quick-fold','table-start');
  } else assert.equal(p.data.handId,current.handId);
  assert.deepEqual(m.routes(),expected);await playing;p.onUnload();
});

test('offline normal fold gets the real local coach and stays to watch through settlement',async()=>{
  const m=mount(''),{p}=m;await m.show();p.useOffline();p.changeSeat({detail:{value:2}});p.start();
  const h=p.hand,advice=strategy.localDecision(perspective(h));await m.play('fold');
  assert.equal(p.hand,h);assert.equal(h.result,null);assert.equal(p.data.stats.hands,0);
  assert.equal(h.actions[0].action,'fold');assert.equal(h.actions[0].source,'玩家');
  assert.equal(p.data.coachRows[0].seq,1);assert.ok(p.data.coachRows[0].text.includes(advice.rationale));
  for(let i=0;i<200 && !h.result;i++) m.think();
  assert.equal(p.hand,h);assert.equal(p.data.settled,true);assert.equal(p.data.stats.hands,1);
  assert.equal(p.data.coachRows.length,1);assert.deepEqual(m.calls,[]);assert.ok(p.data.autoNext);
  const [timer]=m.timers.values();m.think();timer.fn();assert.notEqual(p.hand,h);assert.equal(p.data.stats.hands,1);p.onUnload();
});

test('offline quick fold ignores rapid taps even after the next hand is displayed',async()=>{
  const deals=[],m=mount('',p=>deals.push(p.data.stats.hands)),{p}=m;await m.show();p.useOffline();
  p.changeSeat({detail:{value:2+POS.indexOf('bb')}});p.start();const h=p.hand;
  const first=m.quick(h.handId);await Promise.all([first,m.quick(h.handId),m.quick(p.hand.handId)]);
  assert.deepEqual(deals,[0,1]);assert.equal(h.result.reason,arena.QUICK_FOLD);assert.deepEqual(h.result.actions,[]);
  assert.notEqual(p.hand.handId,h.handId);assert.equal(p.data.stats.net,-1);assert.equal(p.data.stats.hands,1);
  assert.equal(p.data.coachRows.length,0);assert.deepEqual(m.calls,[]);
  m.think();assert.equal(p.data.quickGuard,false);await m.quick();assert.deepEqual(deals,[0,1,2]);p.onUnload();
});

test('stop requires scoring confirmation; early exit waits for end acknowledgement before starting once',async()=>{
  const m=mount(),{p,calls}=m,h=rig();await m.show(view('a',h));m.stop();assert.match(m.modal().content,/计入战绩/);m.end();m.stop();
  m.modal().success({confirm:false});assert.equal(calls.length,2);m.stop();m.modal().success({confirm:true});assert.equal(calls.at(-1).input.version,'a');
  resign(h);await m.respond('table-end',view('b',h));assert.equal(p.data.settled,true);assert.equal(calls.length,3);assert.equal(m.timers.size,0);
  p.start();const second=rig();await m.respond('table-start',view('c',second));m.end();m.end();assert.equal(calls.at(-1).input.handId,second.handId);
  resign(second);await m.respond('table-end',view('d',second));assert.equal(calls.at(-1).route,'table-start');assert.equal(calls.at(-1).input.version,'d');
  await m.respond('table-start',view('e',rig()));assert.equal(p.data.stats.hands,2);assert.equal(calls.length,6);p.onUnload();
});

test('hidden mutations are fenced; reconnect waits for same-owner command then reads once',async()=>{
  const m=mount(),{p,calls}=m,h=rig({heroPos:'bb'});await m.show(view('a',h));const stale=[...m.timers.values()][0].fn;m.think();const next=calls.at(-1);
  p.onHide();assert.equal(p.hand,null);assert.equal(p.data.table.length,0);assert.equal(m.timers.size+m.intervals.size,0);
  const returning=p.onShow();p.connect();stale();await flush();assert.equal(calls.length,3);
  move(h);next.resolve(view('b',h));await flush();assert.equal(calls.length,4);assert.equal(p.data.hasHand,false);
  await m.respond('table-get',view('b',h));await m.respond('table-resume',view('b',h));await returning;
  assert.equal(p.hand.actions.length,1);p.onUnload();
});

test('a stale entry read cannot deal; a hidden automatic start is reconciled before the next entry',async()=>{
  const m=mount(),{p,calls}=m;const stale=p.onShow();await flush();p.onHide();
  await m.respond('table-get',view('ended',null));await stale;assert.equal(calls.length,1);
  const old=rig(),opening=p.onShow();await flush();await m.respond('table-get',view('old',old));
  resign(old);await m.respond('table-resume',view('ended',old));
  assert.equal(calls.at(-1).route,'table-start');p.onHide();const returning=p.onShow();await flush();assert.equal(calls.length,4);
  const h=rig();await m.respond('table-start',view('new',h));await opening;
  assert.equal(p.data.hasHand,false);await m.respond('table-get',view('new',h));await m.respond('table-resume',view('new',h));await returning;
  assert.equal(p.hand.handId,h.handId);assert.equal(calls.length,6);p.onUnload();
});

test('conflicting entry start refreshes even while onShow awaits it; never retries the start',async()=>{
  const m=mount(),{p,calls}=m,h=rig();const entry=p.onShow();await flush();await m.respond('table-get',view('old',h));
  resign(h);await m.respond('table-resume',view('archiving',h));
  assert.equal(calls.at(-1).route,'table-start');calls.at(-1).reject(Object.assign(Error('版本冲突'),{status:409}));await flush();
  assert.equal(calls.at(-1).route,'table-get');assert.deepEqual(Object.keys(calls.at(-1).input),[]);
  await m.respond('table-get',view('archiving',h));await entry;
  assert.equal(calls.length,4);assert.equal(p.connecting,null);assert.equal(p.data.settled,true);assert.equal(m.timers.size,0);p.onUnload();
});

test('manual reconnection after a lost end response reads only active hands and cannot deal',async()=>{
  const m=mount(),{p,calls}=m,h=rig();await m.show(view('a',h));m.stop();m.modal().success({confirm:true});
  calls.at(-1).reject(Error('cloud.callFunction: private details'));await flush();assert.equal(p.data.mode,'blocked');assert.doesNotMatch(p.data.status,/cloud|private/);
  const read=p.connect(tap({}));await flush();assert.equal(calls.at(-1).input.activeOnly,true);
  await m.respond('table-get',view('b',null));await read;assert.equal(p.hand,null);assert.equal(m.timers.size,0);p.onUnload();
});

test('409 refreshes without replay; disconnect clears controls and never takes over play',async()=>{
  const m=mount(),{p,calls}=m,h=rig();await m.show(view('a',h));m.play('fold');calls.at(-1).reject(Object.assign(Error('版本冲突'),{status:409}));
  await flush();move(h,'raise',3);await m.respond('table-get',view('b',h));assert.equal(p.hand.actions[0].action,'raise');
  const stale=[...m.timers.values()][0].fn;m.network(false);stale();p.useOffline();p.start();assert.equal(calls.length,4);assert.equal(p.data.mode,'blocked');
  m.network(true);await flush();assert.equal(calls.at(-1).input.activeOnly,true);await m.respond('table-get',view('b',h));await m.respond('table-resume',view('b',h));m.think();calls.at(-1).reject(Error('断网'));await flush();
  assert.equal(p.data.mode,'blocked');assert.equal(p.hand,null);assert.equal(m.timers.size+m.intervals.size,0);p.onUnload();
});

test('different account does not wait for old model, see cards, accept response or continue early exit',async()=>{
  const m=mount(),{p,calls,state}=m,h=rig();await m.show(view('a',h));m.end();const end=calls.at(-1);p.onHide();state.tag='owner-b';
  await m.show(view('',null));assert.equal(p.data.stats.hands,0);assert.equal(p.data.table.length,0);resign(h);end.resolve(view('b',h));await flush();assert.equal(calls.length,4);
  p.start();state.tag='owner-c';await m.respond('table-start',view('c',rig()));assert.equal(p.data.mode,'blocked');assert.equal(p.data.table.length,0);p.onUnload();
});

test('guest practice is explicit, private, memory-only and never migrated on login',async()=>{
  const m=mount(''),{p,calls,state}=m;await m.show();p.start();assert.equal(p.hand,null);p.useOffline();p.changeSeat({detail:{value:2}});p.start();
  m.play('call');assert.match(p.data.coachRows[0].text,/参考行动/);m.think();assert.equal(p.data.rows[1].source,undefined);assert.equal(p.data.rows[1].hasNote,false);
  p.toggle(tap({hand:p.hand.handId,seq:2}));assert.equal(p.data.rows[1].note,'');const old=p.hand;m.end();assert.ok(old.result);assert.notEqual(p.hand.handId,old.handId);
  const next=p.hand;p.onHide();await m.show();assert.equal(p.hand,next);assert.equal(p.data.stats.hands,1);assert.equal(calls.length,0);
  p.onHide();state.tag='owner-b';await m.show(view('',null));assert.equal(calls.length,1);assert.equal(p.hand,null);assert.equal(p.data.stats.hands,0);p.onUnload();
});

test('offline re-entry stays idle after an explicit stop without counting the old hand again',async()=>{
  const m=mount(''), {p}=m;await m.show();p.useOffline();assert.equal(p.hand,null);
  p.changeSeat({detail:{value:2}});p.start();m.play('call');m.stop();m.modal().success({confirm:true});
  assert.equal(p.data.settled,true);assert.equal(p.data.rows.length,1);
  const stats=structuredClone(p.data.stats);p.onHide();await m.show();
  assert.equal(p.hand,null);assert.equal(p.data.active,false);assert.equal(p.data.rows.length,0);
  assert.equal(stats.hands,1);assert.deepEqual(p.data.stats,stats);assert.deepEqual(m.calls,[]);p.onUnload();
});

for (const finish of ['timer','manual','cancel','hide','disconnect','switch account']) test(`natural result countdown: ${finish} cannot duplicate a deal`,async()=>{
  const m=mount(),{p}=m,h=rig({heroPos:'sb'});await m.show(view('a',h));
  m.think();while (!h.result) move(h,'fold');await m.respond('table-next',view('b',h));
  assert.equal(p.data.autoNext,true);assert.match(p.data.status,/净收益/);assert.equal(p.data.stats.net,h.result.net);
  const [timer]=m.timers.values();assert.ok(timer.delay>=1000 && timer.delay<=2000);
  if (finish==='manual') p.start();
  if (finish==='cancel') p.cancelNext(tap({hand:h.handId}));
  if (finish==='hide') p.onHide();
  if (finish==='disconnect') m.network(false);
  if (finish==='switch account') m.state.tag='other';
  timer.fn();timer.fn();
  if (finish==='timer' || finish==='manual') {
    assert.equal(m.calls.at(-1).input.version,'b');await m.respond('table-start',view('c',rig()));timer.fn();
    assert.equal(p.data.autoNext,false);assert.equal(p.data.active,true);
  } else assert.equal(p.data.autoNext,false);
  assert.equal(m.routes().filter(r=>r==='table-start').length,Number(['timer','manual'].includes(finish)));p.onUnload();
});

test('resume conflict never polls or deals from an unchecked active version',async()=>{
  const m=mount(),{p,calls}=m,h=rig(),entry=p.onShow();await flush();
  await m.respond('table-get',view('a',h,0));calls.at(-1).reject(Object.assign(Error('stale'),{status:409}));await flush();
  await m.respond('table-get',view('b',h,0));await entry;
  assert.deepEqual(m.routes(),['table-get','table-resume','table-get']);assert.deepEqual(Object.keys(calls.at(-1).input),[]);
  assert.equal(p.data.mode,'blocked');assert.equal(m.timers.size+m.intervals.size,0);
  await m.show(view('b',h));assert.equal(p.data.active,true);p.onUnload();
});

for(const interruption of ['hide','disconnect','account','wrong hand','failed']) test(`no stale replacement on ${interruption} during resume`,async()=>{
  const m=mount(),{p,calls}=m,h=rig(),entry=p.onShow();await flush();
  await m.respond('table-get',view('a',h,0));assert.equal(p.data.hasHand,false);assert.equal(m.timers.size+m.intervals.size,0);
  if(interruption==='hide')p.onHide();
  if(interruption==='disconnect')m.network(false);
  if(interruption==='account')m.state.tag='owner-b';
  if(interruption==='failed') calls.at(-1).reject(Error('private diagnostics'));
  else {const ack=interruption==='wrong hand'?rig():h;resign(ack);await m.respond('table-resume',view('b',ack));}
  await entry;assert.deepEqual(m.routes(),['table-get','table-resume']);assert.equal(p.data.hasHand,false);
  assert.equal(m.timers.size+m.intervals.size,0);assert.doesNotMatch(p.data.status,/diagnostics/);p.onUnload();
});

test('offline expiry uses the last voluntary action, not polls, time cards or returning to the page',async()=>{
  const m=mount(''),{p,state}=m;await m.show();p.useOffline();p.changeSeat({detail:{value:2}});p.start();
  const h=p.hand;state.now+=20000;m.play('call');const played=state.now;
  state.now+=15000;m.think();assert.equal(h.lastPlayerActionAt,played);
  p.onHide();state.now=played+300000;await m.show();assert.equal(p.hand,h);assert.equal(h.lastPlayerActionAt,played);
  p.onHide();++state.now;await m.show();assert.notEqual(p.hand.handId,h.handId);assert.equal(h.result.reason,arena.RESIGN);
  assert.equal(p.data.stats.net,h.result.net);assert.equal(p.data.stats.hands,1);p.onUnload();
});

test('offline resume uses an ISO deal time for a legacy hand and settles it before dealing',async()=>{
  const deals=[],m=mount('',p=>deals.push(p.stats.hands)),{p,state}=m;await m.show();p.useOffline();p.start();
  const h=p.hand;delete h.lastPlayerActionAt;h.startedAt=new Date(state.now).toISOString();p.onHide();state.now+=300001;
  await m.show();assert.deepEqual(deals,[0,1]);assert.ok(h.result);assert.notEqual(p.hand.handId,h.handId);p.onUnload();
});

test('offline foreground resume honors original deadline and grants at most one time card',async()=>{
  const m=mount(''),{p}=m;await m.show();p.useOffline();p.changeSeat({detail:{value:2}});p.start();m.tick(30000);assert.equal(p.data.seconds,60);
  assert.ok(p.hand.timeCardUsed);p.onHide();m.tick(60000);await m.show();assert.equal(p.hand.actions[0].action,'fold');assert.equal(m.calls.length,0);p.onUnload();
});
