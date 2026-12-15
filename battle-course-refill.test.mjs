import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {dayKey} from './wechat/cloudfunctions/poker/account.js';
import {createDesktopRefill} from './battle-course-refill.mjs';
import refill from './wechat/cloudfunctions/poker/course-refill.js';
import banks from './wechat/cloudfunctions/poker/course-bank.js';

// Retryable, serial transactions; get() never returns a mutable reference to committed data.
function database() {
  const rows = new Map(); let lock = Promise.resolve();
  const collection = (name, writes) => ({doc:id => {
    const key = name+'/'+id;
    return {get:async () => ({data:structuredClone(writes.get(key) ?? rows.get(key) ?? null)}),
      set:async ({data}) => { writes.set(key, structuredClone(data)); },
      update:async ({data}) => { writes.set(key,{...(writes.get(key) ?? rows.get(key)),...structuredClone(data)}); }};
  }});
  return {rows, collection:name => collection(name,rows), runTransaction(fn) {
    const work = lock.then(async () => {
      const writes = new Map();
      const out = await fn({collection:name => collection(name,writes)});
      for (const [k,v] of writes) rows.set(k,v);
      return out;
    });
    lock = work.catch(() => {}); return work;
  }};
}
function cap(t, name, value) {
  const old = process.env[name]; process.env[name] = value;
  t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
}
function validQuestion(prompt) {
  const anchor = prompt.match(/包含 ([2-9TJQKA][cdhs])/)[1];
  const cards = ['4d','7d','9d','Jd','Qd'].filter(c => c !== anchor);
  return '```json\n' + JSON.stringify({heroCards:[anchor,cards[0]],board:cards.slice(1,4),open:3,menus:[[40,90]],
    ...(prompt.includes('threeBet') && {threeBet:11,depth:251})}) + '\n```';
}
for (const platform of ['desktop','cloud']) test(platform+' refill: low signal only, bounded across workers/restarts, validated shared questions', async t => {
  const dir = await mkdtemp(join(tmpdir(),'course-refill-')); t.after(() => rm(dir,{recursive:true,force:true}));
  const db = database(), learner = 'private-learner-A', minute = 60000, calls = [];
  let now = Date.UTC(2026,11,15,2); t.mock.method(Date, 'now', () => now);
  cap(t,'POKER_COURSE_REFILL_DAILY_LIMIT','4'); cap(t,'POKER_COURSE_REFILL_STAGE_LIMIT','3');
  const bank = platform === 'desktop' ? banks.createDiskBank({dir}) : banks.createCloudBank(db);
  let release, entered, block = new Promise(r => {release=r;}), started = new Promise(r => {entered=r;});
  let invalid = false;
  async function model(owner,prompt,requestId) {
    assert.notEqual(owner,learner); assert.ok(!prompt.includes(learner)); calls.push(requestId);
    entered(); await block; return invalid ? '{"future":"leaked"}' : validQuestion(prompt);
  }
  const worker = () => platform === 'desktop' ? createDesktopRefill({dir,bank,model}) : {
    markLow:stage => refill.markCloudLow(db,stage,learner),
    runOne:() => refill.drainCloudRefill(db,{ai:async (dbArg,owner,{kind,prompt,requestId}) => {
      assert.equal(dbArg,db); assert.equal(kind,'exercise'); assert.equal(owner,'system:course-refill:v1');
      assert.match(requestId,/^[\da-f-]{36}$/); return {text:await model(owner,prompt,requestId)};
    }})};
  const first = worker(), mark = stage => first.markLow(stage,learner), next = () => worker().runOne();
  assert.equal(await next(),'idle'); await mark(0); assert.equal(await next(),'idle');
  const before = await bank.stats(learner,5);
  await Promise.all([mark(5),mark(5)]); assert.equal(calls.length,0);
  const inFlight = first.runOne(); await started;
  await mark(5); assert.equal(await next(),'idle'); release(); assert.equal(await inFlight,'inserted');
  assert.equal((await bank.stats(learner,5)).total,before.total+1);
  now += 2*minute; assert.equal(await next(),'idle');
  await mark(5); invalid=true; assert.equal(await next(),'failed');
  assert.equal((await bank.stats(learner,5)).total,before.total+1);
  await mark(5); now += 3*minute; assert.equal(await next(),'idle');
  now += 13*minute; invalid=false; assert.ok(['duplicate','inserted'].includes(await next()));
  await mark(5); now += 16*minute; assert.equal(await next(),'idle','per-stage reservations capped');
  await mark(6); assert.equal(await next(),'inserted');
  await mark(7); now += 16*minute; assert.equal(await next(),'idle','global reservations capped');
  now += 86400000; assert.equal(await next(),'idle','stale demand expires');
  await mark(5); assert.ok(['duplicate','inserted'].includes(await next()));
  assert.equal(calls.length,5);
  if (platform === 'cloud') {
    assert.equal(new Set(calls).size,calls.length);
    assert.ok(!JSON.stringify([...db.rows.values()]).includes(learner));
  }
});

test('production cloud ai transport charges only the reserved system owner', async t => {
  const db = database(), learner = 'wx_private_a'; let now = Date.UTC(2026,11,16,1);
  t.mock.method(Date,'now',()=>now);
  cap(t,'MINIMAX_API_KEY','test-only'); cap(t,'MINIMAX_ENDPOINT','https://api.minimax.cn/anthropic/v1/messages');
  cap(t,'POKER_AI_DAILY_LIMIT','1'); cap(t,'POKER_COURSE_REFILL_DAILY_LIMIT','4'); cap(t,'POKER_COURSE_REFILL_STAGE_LIMIT','2');
  const vendor = t.mock.method(globalThis,'fetch',async (_url, init) => {
    const prompt = JSON.parse(init.body).messages[0].content;
    assert.ok(!prompt.includes(learner)); return Response.json({content:[{type:'text',text:validQuestion(prompt)}],stop_reason:'end_turn'});
  });
  // A player with no personal allowance left can still signal shared demand.
  const quota = owner => 'poker_ai_quota/' + createHash('sha256').update(JSON.stringify([owner,dayKey(now)])).digest('hex').slice(0,32);
  db.rows.set(quota(learner),{count:1});
  await refill.markCloudLow(db,5,learner); assert.equal(await refill.drainCloudRefill(db),'inserted');
  assert.deepEqual(db.rows.get(quota(learner)),{count:1}); assert.equal(db.rows.get(quota('system:course-refill:v1')).count,1);
  await refill.markCloudLow(db,6,'wx_private_b'); now+=120000;
  assert.equal(await refill.drainCloudRefill(db),'failed'); assert.equal(vendor.mock.callCount(),1);
  assert.equal([...db.rows.keys()].filter(k=>k.startsWith('poker_ai_ops/')).length,1);
});

test('disabled/invalid caps do not even reserve; slow storage and crashes fail closed',async t => {
  const db = database(); cap(t,'POKER_COURSE_REFILL_DAILY_LIMIT','0');
  const ai = async () => { throw Error('unexpected call'); };
  await refill.markCloudLow(db,5); assert.equal(await refill.drainCloudRefill(db,{ai}),'idle');
  process.env.POKER_COURSE_REFILL_DAILY_LIMIT='-1'; await refill.markCloudLow(db,5); assert.equal(db.rows.size,0);
  process.env.POKER_COURSE_REFILL_DAILY_LIMIT='1'; await refill.markCloudLow(db,5);
  const startBy = Date.now()+1000; let now = startBy-1; t.mock.method(Date,'now', () => now);
  const tx = db.runTransaction; db.runTransaction = async fn => { const v=await tx(fn); now=startBy+1; return v; };
  let calls=0; assert.equal(await refill.drainCloudRefill(db,{ai:async()=>{calls++;}, startBy}),'deferred');
  assert.equal(calls,0);
  // A worker lost after reservation cannot buy the same work on redelivery.
  db.runTransaction = tx; now+=86400000; await refill.markCloudLow(db,5);
  let wrote=false; db.runTransaction = fn => { if (wrote) throw Error('storage down'); return tx(fn); };
  const worker = () => refill.drainCloudRefill(db,{ai:async (_db,_owner,{prompt}) => { calls++; wrote=true; return {text:validQuestion(prompt)}; },bank:{add:async()=>true}});
  await assert.rejects(worker(),/storage down/); wrote=false; assert.equal(await worker(),'idle');
  now+=20*60000; await refill.markCloudLow(db,5); assert.equal(await worker(),'idle'); assert.equal(calls,1);
});

test('trusted timer prioritizes even a fast coach; no second paid call or late refill start', async t => {
  const entry = new URL('./wechat/cloudfunctions/poker/index.js',import.meta.url), req=createRequire(entry), exp={};
  let now=10000, coach='none', coached=0, refilled=0, ctx={SOURCE:'wx_trigger'};
  t.mock.method(Date,'now',()=>now);
  const cloud = {init(){}, database:()=>({}), getWXContext:()=>ctx};
  const deps={'wx-server-sdk':cloud,'./ai':{...req('./ai'),configuredModel:()=>({}),ai:async()=>{coached++;}},
    './coach-worker':{drainCoach:async (db,infer)=>{ if (coach==='fast') await infer(); if (coach==='slow-query') now+=4500; }},
    './course-refill':{drainCloudRefill:async (_db,{startBy})=>{assert.ok(startBy>now); refilled++;}}};
  new Function('exports','require',await readFile(entry,'utf8'))(exp,p=>deps[p] || req(p));
  const timer={Type:'Timer',TriggerName:'pokerCoach'};
  coach='fast'; await exp.main(timer); assert.equal(coached,1); assert.equal(refilled,0);
  coach='slow-query'; await exp.main(timer); assert.equal(refilled,0);
  coach='none'; await exp.main(timer); assert.equal(refilled,1);
  ctx={OPENID:'learner',SOURCE:'wx_client'}; await exp.main(timer); assert.equal(refilled,1);
});
