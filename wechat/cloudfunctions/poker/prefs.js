'use strict';
// Small per-user preference documents, stored in the poker_prefs collection.
const { createHash } = require('node:crypto');
const hash = s => createHash('sha256').update(s).digest('hex').slice(0, 32);
const docId = (type, owner) => hash(`${type}:${owner}`);
async function preference(db, owner, type) {
  const rows = await db.collection('poker_prefs').where({ _id: docId(type, owner), owner }).limit(1).get();
  return rows.data[0]?.value || {};
}
async function putPreference(db, owner, type, value) {
  await db.collection('poker_prefs').doc(docId(type, owner)).set({ data: { owner, value } });
}
module.exports = { preference, putPreference, docId, hash };
