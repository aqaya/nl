import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import service from './wechat/cloudfunctions/poker/exercise.js';

const start = stage => ({id:randomUUID(),requestId:randomUUID(),config:{stage}});
const command = h => ({id:h.id,version:h.version,requestId:randomUUID()});
const key = [{recommended:0,explanation:'两位对手的继续范围都需要考虑。',comparisons:['保留摊牌价值。','小注可向较弱的对子取价值。','大注更难被弱牌支付。'],takeaway:'先找能支付价值下注的范围。'}];
const question = {plan:{stage:5,anchor:'As'},refill:true,text:JSON.stringify({heroCards:['As','Kd'],board:['Qs','Jc','Th'],open:2.5,menus:[[33,70]]})};

test('multiway lesson: final answer immediately returns the matching saved explanation; no inference even on retries', async () => {
  const draws = [], low = [];
  const bank = {async draw(owner,id,stage) { draws.push([owner,id,stage]); return {...question,answerKey:key}; }};
  const exercise = service.createExercise({store:service.memoryStore(),bank,onLow:stage=>low.push(stage),model:()=>assert.fail('unexpected model call')});
  const run = (verb,body) => exercise('ownerA',verb,body);
  for (const stage of [0,9,'5',1.5]) await assert.rejects(run('start',start(stage)),{code:'INPUT'});
  const intro = start(5), hand = await run('start',intro);
  assert.equal(hand.stage,5); assert.equal(hand.phase,'hero'); assert.match(hand.question.context,/三人/);
  assert.equal(hand.solution,undefined); assert.equal(hand.feedback,''); assert.doesNotMatch(JSON.stringify(hand),/answerKey|comparisons|继续范围/);
  await assert.rejects(exercise('ownerB','get',{id:hand.id}),{code:'MISSING'});
  assert.deepEqual(await run('start',intro),hand);
  await assert.rejects(run('start',{...intro,config:{stage:4}}),{code:'CONFLICT'});
  await assert.rejects(run('next',command(hand)),{code:'VERSION'});
  await assert.rejects(run('act',{...command(hand),action:'bet',amount:10}),{code:'MOVE'});
  const pick = {...command(hand),action:'answer',amount:1}, done = await run('act',pick);
  assert.equal(done.phase,'done'); assert.deepEqual(await run('act',pick),done);
  assert.deepEqual(draws,[['ownerA',intro.id,5]]); assert.deepEqual(low,[5]);
  assert.equal(done.solution.recommended,hand.question.choices[0]); assert.equal(done.solution.comparison,key[0].comparisons[1]);
  assert.deepEqual(await run('get',{id:hand.id}),done);
  await assert.rejects(run('next',command(done)),{code:'VERSION'});
});

test('questions missing a saved key and previously unfinished sessions never fall back to paid grading',async()=>{
  const store=service.memoryStore(), exercise=service.createExercise({store,bank:{draw:()=>question},model:()=>assert.fail('unexpected inference')});
  await assert.rejects(exercise('A','start',start(5)),{code:'KEY'});
  const id=randomUUID();
  await store.transaction('A',id,Date.now(),()=>({write:{course:true,state:{phase:'review'},version:2,expiry:Date.now()+60000,ops:{}}}));
  for(const [verb,body] of [['get',{id}],['next',command({id,version:2})]]) await assert.rejects(exercise('A',verb,body),{code:'KEY'});
});
