'use strict';
// Server-only. add() is for the trusted question author, never a client RPC.
// draw() also returns private data (including future streets); pass it to deal/view.
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomInt, randomUUID} = require('node:crypto');
const {hash} = require('./prefs');
const {readDoc} = require('./account');
const course = require('./lib/exercise-course');
const {validate} = require('./lib/course-key');

const CAP = 64, RECEIPTS = 128, LOW_WATER = 2;
// CAP * PAIR_BYTES bounds the stage body. Budget receipt bytes separately
// so both document types leave ample headroom below the 1 MiB read limit.
const PAIR_BYTES = 8192, HISTORY_BYTES = 512 * 1024;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const collection = 'poker_course_bank';
function checkStage(stage) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 8) throw new TypeError('Invalid course stage');
}
function token(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 256) throw new TypeError('Invalid bank identifier');
  return hash(value);
}

// Validate each distinct body, not the author-supplied seed id or a stored digest.
// Bounded cache avoids repeatedly solving the range checks on every stage-4 draw.
const valid = new Map();
function checkedQuestion(stage, question) {
  const raw = typeof question === 'string' ? question : JSON.stringify(question);
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 8192) throw new TypeError('Invalid question size');
  const key = stage + ':' + raw;
  if (valid.has(key)) return valid.get(key);
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(raw.trim());
  const parsed = JSON.parse(fenced ? fenced[1] : raw);
  const anchor = parsed?.heroCards?.[0];
  const state = course.deal({stage,anchor}, raw), q = state.hand;
  // Suit names, order within hero/flop/range, and editing the choice menus do
  // not make a new situation. Keep suit relationships and distinguish streets.
  const {heroCards,board,menus,...scenario} = q;
  const streets = [heroCards,board.slice(0,3),board.slice(3,4),board.slice(4)];
  scenario.cards = [...'cdhs'].map(suit => streets.map(cards => cards.filter(c => c[1] === suit)
    .map(c => c[0]).sort().join('')).join('/')).sort();
  if (q.range) scenario.range = q.range.slice().sort();
  const id = hash(JSON.stringify([stage, Object.keys(scenario).sort().map(k => [k,scenario[k]])]));
  const item = {id,anchor,text:JSON.stringify(q),state};
  if (valid.size >= 8 * CAP * 2) valid.delete(valid.keys().next().value);
  valid.set(key,item);
  return item;
}

function entry(stage, question, key) {
  const {id,anchor,text,state} = checkedQuestion(stage,question);
  // Do not cache the key by question or by scenario ID: a corrupt replacement
  // (or a reordered choice menu) must pass validation against the actual hand.
  const answerKey = validate(state,key);
  if (bytes({text,answerKey}) > PAIR_BYTES) throw new TypeError('Invalid course pair size');
  return {id,anchor,text,answerKey};
}

const bundles = new Map();
function bundle(stage) {
  if (!bundles.has(stage)) {
    const items = new Map(), answers = require('./lib/course-seed-answers.json');
    for (const row of require('./lib/course-seeds.json')) if (row.stage === stage) {
      let item;
      try { item = entry(stage,row.question,answers[row.id]); } catch { continue; }
      items.set(item.id,item);
    }
    if (items.size > CAP) throw new Error('Invalid bundled course pool');
    bundles.set(stage,items);
  }
  return bundles.get(stage);
}
function pool(stage, doc) {
  const seeds = bundle(stage), items = new Map(seeds), supplement = [];
  for (const raw of (Array.isArray(doc?.questions) ? doc.questions.slice(0,CAP) : [])) {
    if (items.size >= CAP) break;
    let item;
    try { item = entry(stage,raw?.text,raw?.answerKey); } catch { continue; } // Legacy or damaged pair.
    if (!items.has(item.id)) { items.set(item.id,item); supplement.push(item); }
  }
  return {items,supplement};
}
function inventory(total, remaining) {
  return {total,remaining,capacity:CAP,refill:remaining <= LOW_WATER && total < CAP};
}
function pair({text,answerKey}) { return {text,answerKey}; }
function result(stage, item, refill) {
  return {plan:{stage,anchor:item.anchor},text:item.text,answerKey:JSON.parse(JSON.stringify(item.answerKey)),refill};
}
function history(seen, receipts) {
  const doc = {seen:[...seen],receipts:[]};
  let used = bytes(doc);
  for (let i = receipts.length - 1; i >= 0 && doc.receipts.length < RECEIPTS; i--) {
    used += bytes(receipts[i]) + 1;
    if (used > HISTORY_BYTES) break;
    doc.receipts.push(receipts[i]);
  }
  doc.receipts.reverse();
  return doc;
}

function createBank(transaction) {
  async function inspect(owner,stage,session) {
    checkStage(stage);
    const exposure = `seen-${stage}-${token(owner)}`;
    return transaction(async store => {
      const {items,supplement} = pool(stage,await store.get(`stage-${stage}`));
      const doc = await store.get(exposure);
      let seen = new Set((Array.isArray(doc?.seen) ? doc.seen : []).filter(id => items.has(id)));
      if (!session) return inventory(items.size,items.size-seen.size);
      const receipts = Array.isArray(doc?.receipts) ? doc.receipts.slice(-RECEIPTS) : [];
      const prior = receipts.find(r => r?.session === session);
      if (prior && typeof prior.refill === 'boolean') {
        // Retain the exact draw on replay, even across a seed bundle revision.
        let saved;
        try { saved = entry(stage,prior.text,prior.answerKey); } catch { /* unusable receipt */ }
        if (saved) return result(stage,saved,prior.refill);
      }
      const previous = seen.size === items.size ? [...seen].pop() : null;
      if (previous) seen = new Set();
      const available = item => !seen.has(item.id) && (item.id !== previous || items.size === 1);
      let choices = supplement.filter(available);
      if (!choices.length) choices = [...items.values()].filter(available);
      if (!choices.length) throw new Error('No solved course question available');
      const item = choices[randomInt(choices.length)];
      seen.add(item.id);
      const {refill} = inventory(items.size,items.size-seen.size);
      const next = receipts.filter(r => r?.session !== session).concat({session,...pair(item),refill});
      await store.set(exposure,history(seen,next));
      return result(stage,item,refill);
    });
  }
  return {
    async draw(owner,sessionId,stage) { return inspect(owner,stage,token(sessionId)); },
    async stats(owner,stage) { return inspect(owner,stage,null); },
    async add(stage,question,answerKey) {
      checkStage(stage);
      // The author retains its input object; snapshot the validated key before
      // waiting for a queued or retried write.
      const item = entry(stage,question,answerKey), key = `stage-${stage}`;
      item.answerKey = JSON.parse(JSON.stringify(item.answerKey));
      return transaction(async store => {
        const {items,supplement} = pool(stage,await store.get(key));
        if (items.has(item.id) || items.size >= CAP) return false;
        await store.set(key,{questions:[...supplement,item].map(pair)});
        return true;
      });
    },
  };
}

// Desktop has one server process. Share the queue across bank instances for the
// same directory; each operation changes at most one atomically replaced file.
const queues = new Map();
function createDiskBank({dir}) {
  const root = path.resolve(dir);
  const file = key => path.join(root, key + '.json');
  const store = {
    async get(key) {
      try {
        if ((await fs.stat(file(key))).size > 1024 * 1024) return null;
        return JSON.parse(await fs.readFile(file(key),'utf8'));
      } catch (e) {
        if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
        throw e;
      }
    },
    async set(key,data) {
      await fs.mkdir(root,{recursive:true,mode:0o700});
      const tmp = file(key) + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'});
        await fs.rename(tmp,file(key));
      } finally { await fs.rm(tmp,{force:true}); }
    },
  };
  return createBank(async change => {
    const job = (queues.get(root) || Promise.resolve()).catch(() => {}).then(() => change(store));
    queues.set(root,job);
    try { return await job; } finally { if (queues.get(root) === job) queues.delete(root); }
  });
}

// Provision this collection with NO client read/write permission. Nothing here
// needs a client SDK, collection scan, secondary index or model credential.
function createCloudBank(db) {
  return createBank(change => db.runTransaction(tx => {
    const docs = tx.collection(collection);
    return change({get:key => readDoc(docs.doc(key)), set:(key,data) => docs.doc(key).set({data})});
  }));
}
module.exports = {createDiskBank,createCloudBank};
