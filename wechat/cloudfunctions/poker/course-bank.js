'use strict';
// Server-only. add() is for the trusted question author, never a client RPC.
// draw() also returns private data (including future streets); pass it to deal/view.
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomInt, randomUUID} = require('node:crypto');
const {hash} = require('./prefs');
const {readDoc} = require('./account');
const course = require('./lib/exercise-course');

const CAP = 64, RECEIPTS = 128, LOW_WATER = 2;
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
function entry(stage, question) {
  const raw = typeof question === 'string' ? question : JSON.stringify(question);
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 8192) throw new TypeError('Invalid question size');
  const key = stage + ':' + raw;
  if (valid.has(key)) return valid.get(key);
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(raw.trim());
  const parsed = JSON.parse(fenced ? fenced[1] : raw);
  const anchor = parsed?.heroCards?.[0];
  const q = course.deal({stage,anchor}, raw).hand;
  // Suit names, order within hero/flop/range, and editing the choice menus do
  // not make a new situation. Keep suit relationships and distinguish streets.
  const {heroCards,board,menus,...scenario} = q;
  const streets = [heroCards,board.slice(0,3),board.slice(3,4),board.slice(4)];
  scenario.cards = [...'cdhs'].map(suit => streets.map(cards => cards.filter(c => c[1] === suit)
    .map(c => c[0]).sort().join('')).join('/')).sort();
  if (q.range) scenario.range = q.range.slice().sort();
  const id = hash(JSON.stringify([stage, Object.keys(scenario).sort().map(k => [k,scenario[k]])]));
  const item = {id,anchor,text:JSON.stringify(q)};
  if (valid.size >= 8 * CAP * 2) valid.delete(valid.keys().next().value);
  valid.set(key,item);
  return item;
}

const bundles = new Map();
function bundle(stage) {
  if (!bundles.has(stage)) {
    const items = new Map();
    for (const row of require('./lib/course-seeds.json')) if (row.stage === stage) {
      const item = entry(stage,row.question);
      items.set(item.id,item);
    }
    if (!items.size || items.size > CAP) throw new Error('Invalid bundled course pool');
    bundles.set(stage,items);
  }
  return bundles.get(stage);
}
function pool(stage, doc) {
  const seeds = bundle(stage), items = new Map(seeds), supplement = [];
  for (const raw of (Array.isArray(doc?.questions) ? doc.questions.slice(0,CAP) : [])) {
    if (items.size >= CAP) break;
    let item;
    try { item = entry(stage,raw); } catch { continue; } // Damaged item, keep the rest.
    if (!items.has(item.id)) { items.set(item.id,item); supplement.push(item); }
  }
  return {items,supplement};
}
function inventory(total, remaining) {
  return {total,remaining,capacity:CAP,refill:remaining <= LOW_WATER && total < CAP};
}
function result(stage, item, refill) { return {plan:{stage,anchor:item.anchor},text:item.text,refill}; }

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
        try { saved = entry(stage,prior.text); } catch { /* unusable receipt */ }
        if (saved) return result(stage,saved,prior.refill);
      }
      const previous = seen.size === items.size ? [...seen].pop() : null;
      if (previous) seen = new Set();
      const available = item => !seen.has(item.id) && (item.id !== previous || items.size === 1);
      let choices = supplement.filter(available);
      if (!choices.length) choices = [...items.values()].filter(available);
      const item = choices[randomInt(choices.length)];
      seen.add(item.id);
      const {refill} = inventory(items.size,items.size-seen.size);
      const next = receipts.filter(r => r?.session !== session).concat({session,text:item.text,refill}).slice(-RECEIPTS);
      await store.set(exposure,{seen:[...seen], receipts:next});
      return result(stage,item,refill);
    });
  }
  return {
    async draw(owner,sessionId,stage) { return inspect(owner,stage,token(sessionId)); },
    async stats(owner,stage) { return inspect(owner,stage,null); },
    async add(stage,question) {
      checkStage(stage);
      const item = entry(stage,question), key = `stage-${stage}`;
      return transaction(async store => {
        const {items,supplement} = pool(stage,await store.get(key));
        if (items.has(item.id) || items.size >= CAP) return false;
        await store.set(key,{questions:[...supplement.map(i => i.text),item.text]});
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
