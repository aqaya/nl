import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import bankModule from './wechat/cloudfunctions/poker/course-bank.js';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';

const require = createRequire(import.meta.url);
const seeds = require('./wechat/cloudfunctions/poker/lib/course-seeds.json');
const {createDiskBank, createCloudBank} = bankModule;
const questions = stage => seeds.filter(s => s.stage === stage).map(({question:q}) => typeof q === 'string' ? JSON.parse(q) : q);

async function disk(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(),'battle-course-bank-'));
  t.after(() => rm(parent,{recursive:true,force:true}));
  const dir = path.join(parent,'private');
  return {dir,open:() => createDiskBank({dir})};
}
function cloud() {
  // SDK boundary: no nontransactional collection API; commit only on success.
  let rows = new Map(), tail = Promise.resolve();
  const db = {runTransaction(fn) {
    const job = tail.then(async () => {
      const snapshot = structuredClone(rows);
      const result = await fn({collection(name) {
        assert.equal(name,'poker_course_bank');
        return {doc:key => ({async get() {
          if (!snapshot.has(key)) throw Object.assign(new Error('missing'),{code:'DATABASE_DOCUMENT_NOT_EXIST'});
          return {data:structuredClone(snapshot.get(key))};
        },async set({data}) { snapshot.set(key,structuredClone(data)); }})};
      }});
      rows = snapshot;
      return result;
    });
    tail = job.catch(() => {});
    return job;
  }};
  return {open:() => createCloudBank(db)};
}

// A stage-5 flop not present in the bundle, with enough distinct hero hands to
// exercise the cap. No fixture relies on random draw order or poker seed IDs.
function supplement() {
  const deck = [...'23456789TJQKA'].flatMap(rank => [...'cdhs'].map(s => rank+s));
  const flops = questions(5).map(q => q.board.map(c => c[0]).sort().join());
  const third = deck.find(c => c[1] === 'h' && !'23'.includes(c[0]) && !flops.includes(['2','3',c[0]].sort().join()));
  const board = ['2c','3d',third], rest = deck.filter(c => !board.includes(c));
  return rest.flatMap((a,i) => rest.slice(i+1).map(b => ({board,menus:[[30,75]],open:2,heroCards:[a,b]})));
}
function checkDraw(stage,draw) {
  assert.deepEqual(Object.keys(draw).sort(),['plan','refill','text']);
  const question = JSON.parse(draw.text);
  assert.deepEqual(draw.plan,{stage,anchor:question.heroCards[0]});
  const state = course.deal(draw.plan,draw.text);
  assert.deepEqual(state.hand,question);
  assert.equal(typeof draw.refill,'boolean');
  assert.equal(course.view(state).solution,undefined);
  return draw.text;
}

test('a new empty installation can deal all six private seeds in every stage without an author', async t => {
  const bank = (await disk(t)).open();
  for (let stage=1; stage<=8; stage++) {
    const expected = questions(stage);
    assert.equal(expected.length,6);
    const draws = await Promise.all(expected.map((_,i) => bank.draw('owner',`s${i}`,stage)));
    const hands = draws.map(d => JSON.parse(checkDraw(stage,d)));
    assert.deepEqual(new Set(hands.map(q => JSON.stringify(q))),new Set(expected.map(q => JSON.stringify(q))));
    assert.equal((await bank.stats('owner',stage)).remaining,0);
  }
});

for (const [kind,setup] of [['disk',disk],['cloud',cloud]]) {
  test(`${kind}: concurrent additions, validation, semantic duplicates and author priority`, async t => {
    const store = await setup(t), a = store.open(), b = store.open(), q = supplement()[0];
    const successes = await Promise.all([a.add(5,q),b.add(5,JSON.stringify(q))]);
    assert.deepEqual(successes.sort(),[false,true]);
    assert.equal(await b.add(5,{...q,heroCards:q.heroCards.slice().reverse(),board:q.board.slice().reverse(),menus:[[75,30]]}),false);
    assert.equal(await b.add(5,{...q,menus:[[50,90]]}),false);
    const swapSuit = c => c[0] + ({s:'h',h:'s'}[c[1]] || c[1]);
    assert.equal(await b.add(5,{...q,heroCards:q.heroCards.map(swapSuit),board:q.board.map(swapSuit)}),false);
    assert.equal(await b.add(5,questions(5)[0]),false);
    const r = questions(4)[0];
    assert.equal(await a.add(4,{...r,range:r.range.slice().reverse()}),false);
    for (const invalid of [{...q,answer:'fold'},{...q,id:'source-id'},{...q,heroCards:q.board.slice(0,2)},'not JSON',null]) {
      await assert.rejects(a.add(5,invalid));
    }
    await assert.rejects(a.add(4,q));
    await assert.rejects(a.draw('owner','sid','5'));
    await assert.rejects(a.draw(null,'sid',5));
    assert.deepEqual(await b.stats('owner',5),{total:7,remaining:7,capacity:64,refill:false});
    const replay = await Promise.all([a.draw('owner','sid',5),b.draw('owner','sid',5)]);
    assert.deepEqual(replay[0],replay[1]);
    assert.deepEqual(JSON.parse(checkDraw(5,replay[0])),q);
    assert.equal((await a.stats('owner',5)).remaining,6);
    assert.equal((await b.stats('owner',2)).remaining,6);
    assert.equal((await a.stats('other',5)).remaining,7);
    assert.deepEqual(await a.draw('other','sid',5),replay[0]);
    assert.deepEqual(await store.open().draw('owner','sid',5),replay[0]);
  });

  test(`${kind}: unseen first, low-water signal after a draw, recycle only on exhaustion, replay across cycles`, async t => {
    const store = await setup(t), bank = store.open();
    const cycle = await Promise.all(Array.from({length:6},(_,i) => bank.draw('a','id-'+i,5)));
    assert.equal(new Set(cycle.map(d => checkDraw(5,d))).size,6);
    assert.deepEqual(cycle.map(d => d.refill),[false,false,false,true,true,true]);
    // Stock added at exhaustion is still unseen and must be used before a repeat.
    const q = supplement()[0];
    assert.equal(await bank.add(5,q),true);
    const last = await store.open().draw('a','last',5);
    assert.deepEqual(JSON.parse(last.text),q);
    assert.equal((await bank.stats('a',5)).remaining,0);
    const next = await bank.draw('a','next',5);
    assert.notEqual(next.text,last.text);
    assert.ok(cycle.some(d => d.text === next.text));
    assert.equal(next.refill,false);
    assert.deepEqual(await store.open().draw('a','id-0',5),cycle[0]);
    assert.deepEqual(await bank.draw('a','last',5),last);
    assert.equal((await bank.stats('a',5)).remaining,6);
    assert.equal((await bank.stats('b',5)).remaining,7);
  });

  test(`${kind}: hard stage cap includes seeds and suppresses refill even when exhausted`, async t => {
    const bank = (await setup(t)).open(), candidates = supplement().slice(0,65);
    const inserted = await Promise.all(candidates.map(q => bank.add(5,q)));
    assert.equal(inserted.filter(Boolean).length,58);
    const draws = await Promise.all(candidates.slice(0,64).map((_,i) => bank.draw('a','sid'+i,5)));
    assert.equal(new Set(draws.map(d => d.text)).size,64);
    assert.ok(draws.every(d => d.refill === false));
    assert.deepEqual(await bank.stats('a',5),{total:64,remaining:0,capacity:64,refill:false});
  });
}

test('disk journal is private, bounded and resilient to corrupt JSON or invalid stored entries', async t => {
  const {open,dir} = await disk(t), bank = open(), q = supplement()[0];
  await bank.add(5,q);
  for (let i=0; i<132; i++) await bank.draw('../owner','sid'+i,5);
  const files = await readdir(dir);
  assert.equal(files.length,2);
  const seen = path.join(dir,files.find(k => k.startsWith('seen-'))), stage = path.join(dir,'stage-5.json');
  const history = JSON.parse(await readFile(seen,'utf8'));
  assert.equal(history.receipts.length,128);
  assert.ok(history.seen.length <= 7);
  assert.equal((await stat(seen)).mode & 0o077,0);
  assert.equal((await stat(stage)).mode & 0o077,0);
  await writeFile(seen,'{');
  await writeFile(stage,JSON.stringify({questions:[{...q,answer:0},'invalid',JSON.stringify(q)]}));
  assert.deepEqual(JSON.parse((await open().draw('../owner','fresh',5)).text),q);
  await writeFile(stage,'corrupt');
  assert.equal((await open().stats('other',5)).total,6);
  checkDraw(5,await open().draw('other','fresh',5));
});
