import test from 'node:test';
import assert from 'node:assert/strict';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';

const {prepare, questionPrompt, deal, view, act, opponentPrompt, opponent, reviewPrompt, review} = course;
const json = JSON.stringify, copy = x => JSON.parse(json(x));
const answer = amount => ({action:'answer', amount});
const titles = ['转牌对双方范围的影响 ★★★★★','价值下注与过度保护 ★★★★★','河牌诈唬与阻断牌 ★★★★★','组合数与抓诈唬 ★★★★★','多人底池决策 ★★★★','深筹码3bet底池 ★★★★','针对娱乐玩家的剥削 ★★★★','完整牌局动态决策 ★★★★★'];
// Fixture model instructions: for questionPrompt, emit exactly the fields of
// authored(stage) as JSON. Use the plan's required anchor (fixed here for replay).
// For reviewPrompt, emit {solutions:[...]} with one zero-based recommendation
// and three short public teaching strings per input decision, in input order.
const plan = stage => ({stage, anchor:'As'});
function authored(stage) {
  const n = [0,4,3,5,5,3,3,5,5][stage];
  return {heroCards:['As','Kh'],board:(stage === 1 ? ['9d','7c','4h','Kd'] : stage === 3 ? ['9s','6s','2h','4d','Qs'] : ['Kd','9c','4h','2s','Jd']).slice(0,n),
    open:2.5, menus:stage === 8 ? [[40,80],[50,100],[33,75]] : stage === 4 ? [] : [[40,80]],
    ...({4:{range:['JJ','AQo'],wager:75},6:{depth:250,threeBet:10},7:{samples:30,folds:5}}[stage])};
}
const start = stage => deal(plan(stage),json(authored(stage)));
const notes = i => ({recommended:i%2,explanation:`第${i+1}步依据`,comparison:`第${i+1}步对比`,takeaway:`第${i+1}步要点`});
const solve = n => json({solutions:Array.from({length:n},(_,i)=>notes(i))});
function rejectsUnchanged(s,fn) { const before = copy(s); assert.throws(fn); assert.deepEqual(s,before); }

test('strict route contract and usable generation instructions for every stage', () => {
  assert.deepEqual(Object.keys(course).sort(),['prepare','questionPrompt','deal','view','act','opponentPrompt','opponent','reviewPrompt','review'].sort());
  for (const c of [null,{},[],{stage:0},{stage:9},{stage:'1'},{stage:1.5},{stage:2,answer:1}]) assert.throws(()=>prepare(c));
  for (let stage=1; stage<=8; stage++) {
    const p = prepare({stage}); assert.equal(p.stage,stage); assert.match(p.anchor,/^[2-9TJQKA][shdc]$/);
    const prompt = questionPrompt(copy(p)); assert.ok(prompt.includes(p.anchor) && prompt.includes(titles[stage-1]));
    for (const k of Object.keys(authored(stage))) assert.ok(prompt.includes(k));
    assert.ok(Buffer.byteLength(prompt) < 8192);
    assert.equal(deal(plan(stage),'```json\n'+json(authored(stage))+'\n```').stage,stage);
  }
});

test('each single decision has a stage-specific playable spot and separate, blind-until-done review', () => {
  const specifics = [/翻牌 BB 过牌，你下注.*转牌 BB 过牌/,/价值与保护/,/移除了哪些/,/JJ、AQo.*等频下注/,/BB、CO 依次过牌，三人仍在局/,/250 BB.*3bet 到 10 BB.*底池 21.5 BB，有效后手 240 BB/,/30 次.*弃牌 5 次/];
  for (let stage=1;stage<=7;stage++) {
    const s = start(stage), v = view(s), q = v.question;
    assert.deepEqual(Object.keys(v).sort(),['stage','phase','question','step','total','feedback'].sort());
    assert.deepEqual(Object.keys(q).sort(),['prompt','context','heroCards','board','choices'].sort());
    assert.equal(v.stage,stage); assert.equal(v.step,1); assert.equal(v.total,1); assert.equal(v.phase,'hero'); assert.equal(v.feedback,'');
    assert.match(q.prompt+q.context,specifics[stage-1]); assert.deepEqual(q.board,authored(stage).board);
    assert.equal(new Set(q.choices).size,q.choices.length);
    const saved = copy(q); q.choices.pop(); q.board.pop(); q.heroCards.pop(); assert.deepEqual(view(s).question,saved);
    assert.throws(()=>reviewPrompt(s)); assert.throws(()=>review(s,solve(1)));
    assert.equal(act(s,answer(1)),s); assert.equal(view(s).phase,'review'); assert.equal(view(s).solution,undefined);
    assert.deepEqual(JSON.parse(reviewPrompt(s).split('\n').at(-1)),[{...saved,chosen:1}]);
    const expected = stage === 4 ? Number(s.math.edge > 0) : 0;
    if (stage === 4) {
      assert.ok(!('math' in v)); assert.match(reviewPrompt(s),/经逐组合核算/);
      assert.throws(()=>review(s,json({solutions:[{...notes(0),recommended:1-expected}]})),/权益/);
    }
    assert.equal(review(s,json({solutions:[{...notes(0),recommended:expected}]})),s); const done = view(s); assert.equal(done.phase,'done');
    assert.deepEqual(done.solution,{...notes(0),recommended:saved.choices[expected]}); assert.ok(done.feedback.includes(saved.choices[1]));
    done.solution.takeaway='changed'; assert.notEqual(view(s).solution.takeaway,'changed');
    assert.throws(()=>reviewPrompt(s)); assert.throws(()=>review(s,solve(1))); assert.throws(()=>act(s,answer(0)));
  }
});

test('generation rejects non-JSON, model-authored spoilers, impossible spots and invalid menus', () => {
  const invalid = (stage,change) => assert.throws(()=>deal(plan(stage),json({...authored(stage),...change})));
  for (const t of [null,'','[]','null','prefix {}',json(authored(1))+' trailing','界'.repeat(2731)]) assert.throws(()=>deal(plan(1),t));
  for (const change of [{board:['Kh','9c','2s','Jd']},{board:['1x','9c','2s','Jd']},{board:['Kd']},{heroCards:['As','As']},
    {heroCards:['Ad','Kh']},{recommended:0},{prompt:'正确答案是 …'},{open:'2.5'},{menus:[[40,40]]},{menus:[[24,50]]},{menus:[[30,'50']]}]) invalid(1,change);
  invalid(1,{board:['Kd','9s','2c','5h']}); invalid(1,{menus:[[30,31]]});
  invalid(2,{board:['4c','4d','Jd']}); invalid(3,{board:['9s','6h','2h','4d','Qs']});
  invalid(3,{heroCards:['As','Ks']}); invalid(8,{menus:[[33,75]]});
  for (const range of [['JJ','JJs'],['AQo','AQo'],['JJ','KK'],['AQo','ATo']]) invalid(4,{range});
  invalid(4,{range:['AA','KK'],heroCards:['As','Ah'],board:['Ac','Ad','4h','2s','Jd']});
  invalid(4,{wager:0}); invalid(5,{live:2}); invalid(6,{depth:100}); invalid(6,{threeBet:4});
  invalid(7,{samples:0}); invalid(7,{folds:15}); invalid(7,{folds:31});
});

test('stage 8: replay all 81 answer paths; actual sizing, checks and calls drive pot and river branch', () => {
  const hand = authored(8), opens = [2.5,3,3.5], cents = n => Math.round(n*10);
  for (let path=0;path<81;path++) {
    let s=start(8), digits=path, pot=15, stack=1500, lastMove='';
    const decisions=[];
    for (let at=0;at<4;at++) {
      const v=view(s), q=v.question, n=[0,3,4,5][at];
      assert.deepEqual([v.stage,v.step,v.total,v.phase,v.feedback],[8,at+1,4,'hero','']); assert.equal(v.solution,undefined);
      assert.deepEqual(q.board,hand.board.slice(0,n)); assert.deepEqual(q.heroCards,hand.heroCards);
      for (const unseen of hand.board.slice(n)) assert.ok(!json(v).includes(unseen));
      assert.ok(q.context.includes(lastMove)); assert.equal(q.choices.length,3); assert.throws(()=>reviewPrompt(s));
      const i=digits%3; digits=Math.floor(digits/3); decisions.push({...q,chosen:i});
      const lead=at===3 && s.answers[2]===0;
      if (lead) {
        const bet=Math.round(pot/2); pot+=bet; stack-=bet;
        assert.deepEqual(q.choices,['弃牌',`跟注 ${bet/10} BB`,`加注到 ${3*bet/10} BB`]); assert.match(q.context,/河牌 BB 向 .*领打/);
      }
      assert.ok(q.context.includes(`当前底池 ${pot/10} BB，有效后手 ${stack/10} BB`));
      if (at===0) {
        assert.deepEqual(q.choices,opens.map(n=>`开池到 ${n} BB`));
        const paid=cents(opens[i]); pot=2*paid+5; stack-=paid; lastMove=`你开池到 ${paid/10} BB`;
      } else if (!lead) {
        const sizes=[0,...hand.menus[at-1].map(p=>Math.max(10,Math.round(pot*p/100)))];
        assert.deepEqual(q.choices,sizes.map(n=>n ? `下注 ${n/10} BB` : '过牌'));
        const paid=sizes[i]; pot+=2*paid; stack-=paid; lastMove=paid ? `你下注 ${paid/10} BB，BB 跟注。` : '你过牌。';
      }
      s=act(copy(s),answer(i));
    }
    assert.equal(view(s).phase,'review'); const prompt=reviewPrompt(copy(s));
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)),decisions); assert.ok(Buffer.byteLength(prompt)<8192);
    const done=view(review(copy(s),solve(4))); assert.equal(done.phase,'done'); assert.equal(done.step,4);
    decisions.forEach((q,i)=>{
      assert.ok(done.feedback.includes(`你选「${q.choices[q.chosen]}」，推荐「${q.choices[i%2]}」`));
      for (const k of ['explanation','comparison','takeaway']) assert.ok(done.feedback.includes(notes(i)[k]));
    });
    assert.equal(done.solution.recommended,decisions[3].choices[1]);
  }
});

test('invalid submissions and partial or oversized review replies never consume a decision', () => {
  const s=start(8);
  for (const f of [()=>opponentPrompt(s),()=>opponent(s,'{}'),()=>review(s,solve(4)),...[
    null,{},answer(-1),answer(3),answer(0.5),answer('1'),{action:'call',amount:0},{...answer(1),extra:1}
  ].map(req=>()=>act(s,req))]) rejectsUnchanged(s,f);
  for (let i=0;i<4;i++) act(s,answer(0));
  rejectsUnchanged(s,()=>act(s,answer(0)));
  for (const delta of [{recommended:'0'},{recommended:9},{explanation:'界'.repeat(81)},{comparison:''},{takeaway:'  '},{reasoning:'private'}]) {
    rejectsUnchanged(s,()=>review(s,json({solutions:[notes(0),notes(1),notes(2),{...notes(3),...delta}]})));
  }
  for (const t of [solve(3),'not JSON',solve(4)+' '.repeat(8192),json({solutions:[],extra:1})]) rejectsUnchanged(s,()=>review(s,t));
  const max=Array.from({length:4},()=>({recommended:0,explanation:'据'.repeat(80),comparison:'比'.repeat(60),takeaway:'理'.repeat(40)}));
  review(s,json({solutions:max})); assert.ok(Buffer.byteLength(json(s))<=8192); assert.ok(Buffer.byteLength(json(view(s)))<=8192);
});
