import test from 'node:test';
import assert from 'node:assert/strict';
import rules from './wechat/cloudfunctions/poker/lib/exercise-core.js';

const {prepare, questionPrompt, deal, view, act, opponentPrompt, opponent, reviewPrompt, review} = rules;
const orders = {6:['utg','hj','co','btn','sb','bb'], 9:['utg','utg1','mp','lj','hj','co','btn','sb','bb']};
const streets = {preflop:0,flop:3,turn:4,river:5};
const pots = ['srp','3bet','4bet','squeeze'];
const config = {seats:6,pot:'srp',hero:'bb',villain:'btn',street:'preflop',stack:100,mode:'play'};
const fixture = (plan, route = plan.routes[0], sizing = 'standard') => ({route:route.id,sizing,
  heroCards:['As','Kd'],villainCards:['Qh','Qd'],board:['2c','3c','Qs','6h','7h'].slice(0, streets[plan.config.street])});
const create = (overrides = {}, choose = routes => routes[0]) => {
  const plan = prepare({...config,...overrides}); return deal(plan, JSON.stringify(fixture(plan, choose(plan.routes))));
};
const json = JSON.stringify;
const copy = s => JSON.parse(json(s));
const move = (action, amount = 0) => ({action, amount});
const parsedContext = prompt => JSON.parse(prompt.split('\n').at(-1));
const total = v => Math.round(v.pot * 10) + v.seats.reduce((sum,p) => sum + Math.round(p.stack * 10),0);
const checkConservation = (s,n) => assert.equal(total(view(s)), n * 10);
const assertAtomic = (s, fn) => { const before = json(s); assert.throws(fn); assert.equal(json(s),before); };

// Independent accounting oracle in integer tenths of BB. Replay only the public
// action history and blinds, without trusting any engine limits/stacks/totals.
function auditPoint(v, c) {
  const order = orders[c.seats], post = [...order.slice(-2), ...order.slice(0,-2)];
  const money = Object.fromEntries(order.map(pos => [pos,{stack:c.stack*10, paid:0, folded:false, acted:false}]));
  let pot = 0, high = 10, increment = 10, street = 'preflop', turn = 0;
  function pay(p, chips) { assert.ok(chips >= 0 && chips <= p.stack); p.stack -= chips; p.paid += chips; pot += chips; }
  pay(money.sb,5); pay(money.bb,10);
  for (const a of [...v.actions, {street:v.street, pos:v.hero, action:'decision'}]) {
    if (a.street !== street) {
      assert.ok(Object.values(money).every(p => p.folded || (p.acted && p.paid === high)));
      assert.equal(Object.keys(streets).indexOf(a.street), Object.keys(streets).indexOf(street) + 1);
      street = a.street; turn = 0; high = 0; increment = 10;
      for (const p of Object.values(money)) { p.paid = 0; p.acted = false; }
    }
    const circle = street === 'preflop' ? order : post;
    const next = [...circle.slice(turn),...circle.slice(0,turn)].find(pos => !money[pos].folded && (!money[pos].acted || money[pos].paid < high));
    assert.equal(a.pos,next); turn = (circle.indexOf(next) + 1) % circle.length;
    const p = money[next];
    if (a.action === 'decision') {
      assert.equal(v.legal.call, (high - p.paid) / 10);
      assert.equal(v.legal.min, Math.min(high + increment, p.paid + p.stack) / 10);
      assert.equal(v.legal.max, (p.stack + p.paid) / 10); break;
    }
    const amount = Math.round(a.amount * 10);
    switch (a.action) {
      case 'fold': assert.ok(high > p.paid); p.folded = true; break;
      case 'call': assert.equal(amount,high-p.paid); pay(p,amount); break;
      case 'check': assert.equal(high,p.paid); break;
      case 'bet': case 'raise':
        assert.equal(a.action,high ? 'raise' : 'bet'); assert.ok(amount >= high + increment);
        increment = amount - high; high = amount; pay(p,amount-p.paid); break;
      default: assert.fail(`Unexpected route move: ${a.action}`);
    }
    p.acted = true;
  }
  assert.equal(v.pot,pot / 10);
  for (const {pos,paid,stack,folded} of v.seats) {
    assert.deepEqual([paid,stack,folded],[money[pos].paid / 10,money[pos].stack / 10,money[pos].folded]);
  }
  assert.equal(total(v),c.stack*c.seats*10);
}

test('exact interface; refuse impossible or malformed configurations without changing filters', () => {
  assert.deepEqual(Object.keys(rules).sort(), ['prepare','questionPrompt','deal','view','act','opponentPrompt','opponent','reviewPrompt','review'].sort());
  for (const invalid of [{seats:8},{seats:'6'},{pot:'limp'},{hero:'utg1'},{villain:'UTG'},{hero:'btn'},
    {street:'showdown'},{stack:'100'},{stack:25},{mode:'multi'},{extra:1}]) assert.throws(() => prepare({...config,...invalid}));
  for (const invalid of [null, {}, []]) assert.throws(() => prepare(invalid));
  for (const [hero,villain,pot] of [['utg','bb','srp'],['utg','bb','squeeze'],['bb','sb','3bet']]) {
    assert.throws(() => prepare({...config,hero,villain,pot}), /随机/);
  }
  for (const seats of [6,9]) for (const pot of [...pots,'random']) for (const street of Object.keys(streets)) {
    const p = prepare({...config,seats,pot,street,hero:'random',villain:'random'});
    assert.notEqual(p.config.hero,p.config.villain); assert.ok(p.routes.length && pots.includes(p.config.pot));
    assert.ok(pot === 'random' || pot === p.config.pot);
    assert.deepEqual(copy(p),p); const prompt = questionPrompt(p);
    for (const r of p.routes) assert.ok(prompt.includes(json(r.id)));
    assert.ok(Buffer.byteLength(prompt) < 24576);
  }
});

test('every offered positional route replays from blinds to exactly the two requested live seats', () => {
  for (const seats of [6,9]) for (const [i,hero] of orders[seats].entries()) for (const [j,villain] of orders[seats].entries()) {
    if (hero === villain) continue;
    for (const pot of pots) for (const street of Object.keys(streets)) {
      const stack = [50,100,200][(i+j) % 3], c = {...config,seats,hero,villain,pot,street,stack};
      const compatible = street !== 'preflop' ? pot !== 'squeeze' || Math.max(i,j) >= 2 :
        ({srp:hero === 'bb', '3bet':i < j, '4bet':i > j, squeeze:i > 0 && i < j})[pot];
      if (!compatible) { assert.throws(() => prepare(c),/随机/); continue; }
      const p = prepare(c); assert.deepEqual(p.config,c);
      assert.equal(new Set(p.routes.map(r=>r.id)).size,p.routes.length);
      for (const [k,r] of p.routes.entries()) {
        const q = fixture(p,r,['compact','standard','large'][k % 3]);
        const s = deal(p,json(q)), v = view(s); assert.equal(v.phase,'hero'); assert.equal(v.street,street);
        assert.deepEqual(v.seats.map(x=>x.pos),orders[seats]);
        assert.deepEqual(v.seats.filter(x=>!x.folded).map(x=>x.pos).sort(), [hero,villain].sort());
        assert.deepEqual(v.board,q.board); assert.deepEqual(v.heroCards,q.heroCards);
        const used = [...s.deck,...v.board,...s.seats.flatMap(p=>p.holeCards)];
        assert.equal(used.length,new Set(used).size); assert.equal(used.length,52-Object.keys(streets).indexOf(street));
        const pre = v.actions.filter(a=>a.street === 'preflop' && a.action !== 'fold');
        assert.equal(pre.filter(a=>a.action === 'raise').length,({srp:1,'3bet':2,'4bet':3,squeeze:2})[pot]);
        if (pot === 'squeeze') {
          assert.deepEqual(pre.slice(0,3).map(a=>a.action), ['raise','call','raise']);
          assert.equal(new Set(pre.slice(0,3).map(a=>a.pos)).size,3);
        }
        auditPoint(v,c);
      }
    }
  }
});

test('validate schema, card counts, notation, duplicates, route membership and sizes before dealing', () => {
  const plan = prepare({...config,street:'turn'}), q = fixture(plan);
  for (const change of [{route:1},{route:'no-route'},{sizing:'constructor'},{sizing:'small'},
    {heroCards:['as','Kd']},{heroCards:['As','Kd','Qc']},{villainCards:['xx','Ts']},{board:['As',...q.board.slice(1)]},
    {board:[...q.board,'Js']},{villainCards:['Qh','Qh']},{heroCards:'As Kd'},{result:'hero wins'},{pot:8}]) {
    assert.throws(() => deal(plan,json({...q,...change})));
  }
  for (const text of [q,'','null','[]',json(q)+' trailing','prefix '+json(q),'{bad','x'.repeat(8193)]) assert.throws(() => deal(plan,text));
  assert.equal(view(deal(plan,'```json\n'+json(q)+'\n```')).phase,'hero');
});

test('nine-handed cold caller responds to a real squeeze after opener folds; blind and dead money count', () => {
  const p = prepare({...config,seats:9,hero:'mp',villain:'bb',pot:'squeeze'});
  const q = fixture(p,p.routes.find(r=>r.open==='utg1'));
  const s = deal(p,json(q)), v = view(s);
  assert.deepEqual(v.actions.filter(a=>a.action!=='fold').map(a=>[a.pos,a.action,a.amount]),
    [['utg1','raise',2.5],['mp','call',2.5],['bb','raise',10]]);
  assert.equal(v.actions.at(-1).pos,'utg1'); assert.equal(v.actions.at(-1).action,'fold');
  assert.equal(v.pot,15.5); assert.deepEqual(v.legal,{actions:['fold','call','raise','allin'],min:17.5,max:100,call:7.5});
  act(s,move('fold')); assert.equal(view(s).phase,'review'); assert.match(s.result,/bb.*8 BB/); checkConservation(s,900);
  assert.equal(view(s).seats.find(p=>p.pos==='bb').stack,105.5); assert.deepEqual(s.board,[]);
});

test('single decision stops before next street; review uses only immutable pre-choice context', () => {
  const s = create({mode:'single'}), before = view(s);
  const tamper = view(s); tamper.seats[0].stack = -1; tamper.heroCards.pop(); tamper.actions[0].amount = -1; tamper.legal.actions.pop();
  assert.deepEqual(view(s),before); assert.equal(before.pot,4); assert.equal(before.legal.call,1.5);
  assert.equal(act(s,move('call')),s); assert.equal(s.phase,'review'); assert.deepEqual(view(s).board,[]);
  assert.equal(view(s).pot,5.5); assert.deepEqual(view(s).legal.actions,[]); checkConservation(s,600);
  const ctx = parsedContext(reviewPrompt(copy(s)));
  assert.equal(ctx.pot,before.pot); assert.deepEqual(ctx.actions,before.actions); assert.deepEqual(ctx.seats,before.seats);
  assert.deepEqual(ctx.legal,before.legal); assert.deepEqual(ctx.choice,move('call',1.5));
  assert.deepEqual(ctx.heroCards,['As','Kd']); assert.equal(ctx.result, undefined);
  for (const bad of ['{}','plain response',json({feedback:' '}),json({feedback:3}),json({feedback:'ok',answer:42}),json({feedback:'a'.repeat(3001)})]) {
    assertAtomic(s,()=>review(s,bad));
  }
  assert.equal(review(s,json({feedback:'  比较跟注与加注的尺度。 '})),s);
  assert.equal(view(s).feedback,'比较跟注与加注的尺度。'); assert.equal(view(s).phase,'done');
  for (const fn of [()=>act(s,move('call')),()=>opponent(s,json(move('call'))),()=>review(s,json({feedback:'again'})),()=>reviewPrompt(s),()=>opponentPrompt(s)]) assertAtomic(s,fn);
});

test('validate every action exactly, keep rejection retryable, use street totals, not incremental raises', () => {
  const s = create(), original = view(s);
  assert.deepEqual(original.legal,{actions:['fold','call','raise','allin'],min:4,max:100,call:1.5});
  for (const bad of [move('check'),move('bet',4),move('raise',3.9),move('raise',4.05),move('raise',101),move('raise','4'),move('allin',99),
    move('call',2.5),move('fold',1),move('fold',null),move('raise',NaN),{action:'fold'},{...move('fold'),pot:1}]) assertAtomic(s,()=>act(s,bad));
  assertAtomic(s,()=>opponentPrompt(s)); assertAtomic(s,()=>opponent(s,json(move('fold'))));
  act(s,move('raise',8.5)); assert.equal(s.phase,'opponent'); assert.equal(view(s).pot,11.5);
  assert.deepEqual(view(s).legal,{actions:['fold','call','raise','allin'],min:14.5,max:100,call:6});
  for (const bad of [move('check'),move('raise',14.4),move('call',8.5),move('raise','14.5'),{...move('fold'),reason:'bluff'}]) assertAtomic(s,()=>opponent(s,json(bad)));
  assertAtomic(s,()=>act(s,move('fold'))); assertAtomic(s,()=>reviewPrompt(s));
  const ctx = parsedContext(opponentPrompt(s)); assert.deepEqual(ctx.holeCards,['Qh','Qd']); assert.equal(ctx.actor,'btn');
  for (const secret of ['As','Kd',s.deck.at(-1),...s.seats.find(p=>p.pos==='utg').holeCards]) assert.ok(!json(ctx).includes(json(secret)));
  opponent(s,json(move('raise',14.5))); assert.equal(s.phase,'hero'); assert.equal(view(s).legal.min,20.5);
  act(s,move('call',6)); assert.equal(s.phase,'hero'); assert.equal(s.street,'flop'); assert.equal(view(s).pot,29.5);
  assert.deepEqual(view(s).legal,{actions:['check','bet','allin'],call:0,min:1,max:85.5});
  for (const bad of [move('fold'),move('call'),move('raise',2),move('bet',0.9),move('check',1)]) assertAtomic(s,()=>act(s,bad));
  checkConservation(s,600);
});

test('opponent can fold to a postflop bet: return uncalled chips, no future cards or bet leakage into review', () => {
  const s = create({street:'flop'}), before = view(s);
  act(s,move('bet',3.2)); assert.equal(view(s).pot,8.7);
  opponent(s,json(move('fold'))); checkConservation(s,600);
  assert.equal(s.phase,'review'); assert.deepEqual(s.board,before.board); assert.match(s.result,/bb 赢得 5\.5 BB/);
  assert.equal(view(s).seats.find(p=>p.pos==='bb').stack,103);
  const ctx = parsedContext(reviewPrompt(s)); assert.deepEqual(ctx.actions,before.actions); assert.deepEqual(ctx.choice,move('bet',3.2));
});

test('short all-in cannot be raised; runout and payout conserve chips, and no future card reaches review', () => {
  let s = create({stack:50}); act(s,move('raise',35));
  assert.deepEqual(view(s).legal,{actions:['fold','call','allin'],min:50,max:50,call:32.5});
  assertAtomic(s,()=>opponent(s,json(move('raise',50))));
  opponent(s,json(move('allin'))); assert.deepEqual(view(s).legal.actions,['fold','call','allin']);
  assert.equal(view(s).legal.call,15); checkConservation(s,300);
  s = copy(s); act(s,move('allin',50));
  assert.equal(s.phase,'review'); assert.equal(s.street,'river'); assert.equal(view(s).board.length,5); assert.match(s.result,/摊牌.*100\.5 BB/);
  checkConservation(s,300); const ctx = parsedContext(reviewPrompt(s)); assert.equal(ctx.street,'preflop'); assert.equal(ctx.choice.amount,35);
  for (const card of [...s.board,'Qh','Qd']) assert.ok(!json(ctx).includes(json(card)));
  for (const key of ['deck','reserved','focus','actor','holeCards','villainCards']) assert.ok(!Object.hasOwn(view(s),key));
});

test('known river results: hand evaluator awards stronger hand; tied board splits odd tenth left of BTN', () => {
  const p = prepare({...config,street:'river',seats:9}), r = p.routes.find(r=>r.prior==='checks' && r.target==='no-bet');
  for (const tie of [false,true]) {
    const q = fixture(p,r); if (tie) q.board = ['Ts','Js','Qs','Ks','As'], q.heroCards = ['Ah','Kd'];
    const s = deal(p,json(q)); act(s,move('check')); opponent(s,json(move('check')));
    assert.equal(s.phase,'review'); assert.equal(view(s).pot,0); assert.ok(view(s).seats.every(p=>p.paid===0));
    const stacks = Object.fromEntries(view(s).seats.map(p=>[p.pos,p.stack]));
    assert.equal(stacks.bb,tie ? 100.3 : 97.5); assert.equal(stacks.btn,tie ? 100.2 : 103); checkConservation(s,900);
    assert.match(s.result,tie ? /bb、btn 平分/ : /btn 赢得/);
  }
});

test('uninterrupted play can check/call all the way to river across JSON session boundaries', () => {
  for (const seats of [6,9]) for (const pot of pots) {
    const p = prepare({...config,seats,pot,hero:'random',villain:'random'});
    let s = deal(p,json(fixture(p))); const visited = new Set();
    for (let n = 0; s.phase !== 'review'; n++) {
      assert.ok(n <= 8); visited.add(s.street); const request = move(view(s).legal.call ? 'call' : 'check');
      s = s.phase === 'hero' ? act(copy(s),request) : opponent(copy(s),json(request)); checkConservation(s,seats*100);
    }
    assert.deepEqual([...visited],Object.keys(streets)); assert.equal(s.board.length,5); assert.ok(s.result.includes('摊牌'));
    assert.deepEqual(parsedContext(reviewPrompt(s)).board,[]); assert.equal(review(s,json({feedback:'复盘'})).phase,'done');
  }
});
