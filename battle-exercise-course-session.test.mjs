import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import service from './wechat/cloudfunctions/poker/exercise.js';

const start = stage => ({id:randomUUID(),requestId:randomUUID(),config:{stage}});
const command = h => ({id:h.id,version:h.version,requestId:randomUUID()});

test('multiway lesson: private until answered, incompatible operations and lost replies do not spend again', async () => {
  const prompts = [], draws = [], low = [];
  const bank = {async draw(owner,id,stage) {
    draws.push([owner,id,stage]);
    return {plan:{stage,anchor:'As'},refill:true,text:JSON.stringify({heroCards:['As','Kd'],board:['Qs','Jc','Th'],open:2.5,menus:[[33,70]]})};
  }};
  const exercise = service.createExercise({store:service.memoryStore(),bank,onLow:stage=>low.push(stage),model:async (_,prompt) => {
    prompts.push(prompt);
    assert.match(prompt,/多人底池决策/);
    return JSON.stringify({solutions:[{recommended:0,explanation:'两位对手的继续范围都需要考虑。',comparison:'较大下注会让更弱的牌弃牌。',takeaway:'先找能支付价值下注的范围。'}]});
  }});
  const run = (verb,body) => exercise('ownerA',verb,body);
  for (const stage of [0,9,'5',1.5]) await assert.rejects(run('start',start(stage)),{code:'INPUT'});
  assert.equal(prompts.length,0);
  const intro = start(5), hand = await run('start',intro);
  assert.equal(hand.stage,5); assert.equal(hand.phase,'hero'); assert.match(hand.question.context,/三人/);
  assert.equal(hand.solution,undefined); assert.equal(hand.feedback,'');
  await assert.rejects(exercise('ownerB','get',{id:hand.id}),{code:'MISSING'});
  assert.deepEqual(await run('start',intro),hand);
  await assert.rejects(run('start',{...intro,config:{stage:4}}),{code:'CONFLICT'});
  await assert.rejects(run('next',command(hand)),{code:'VERSION'});
  await assert.rejects(run('act',{...command(hand),action:'bet',amount:10}),{code:'MOVE'});
  const pick = {...command(hand),action:'answer',amount:1}, answered = await run('act',pick);
  assert.deepEqual(await run('act',pick),answered); assert.equal(answered.phase,'review'); assert.equal(prompts.length,0);
  assert.deepEqual(draws,[['ownerA',intro.id,5]]); assert.deepEqual(low,[5]);
  const solve = command(answered), done = await run('next',solve);
  assert.deepEqual(await run('next',solve),done); assert.equal(done.phase,'done'); assert.equal(prompts.length,1);
  assert.equal(done.solution.recommended,hand.question.choices[0]); assert.match(done.feedback,/两位对手/);
});
