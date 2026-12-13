'use strict';
const {AccountError,readDoc,userId} = require('./account');
const {hash} = require('./prefs');
const {id,positions,boardSize} = require('./history-validation');
const ref = (db,owner) => db.collection('poker_live').doc(hash(`live:${owner}`));
const chips = n => Number.isFinite(n) && n >= 0;
const cards = xs => Array.isArray(xs) && xs.every(c => typeof c === 'string' && /^[2-9TJQKA][cdhs]$/.test(c));
const sized = (xs,n) => Array.isArray(xs) && xs.length === n;
const snapshot = x => chips(x?.pot) && cards(x.board) && positions.every(p => chips(x.stacks?.[p]));
function validHand(h) {
  if (!h || !id(h.handId) || h.result !== null || !positions.includes(h.heroPos) || !positions.includes(h.actor) ||
      !Number.isFinite(Date.parse(h.startedAt)) || !chips(h.highBet) || !chips(h.minRaise) || !chips(h.pot) ||
      !snapshot(h.initial) || !cards(h.deck) || !cards(h.board) || !sized(h.board,boardSize[h.street]) || !sized(h.seats,6) ||
      !Number.isSafeInteger(h.deadline) || h.deadline <= 0 || typeof h.timeCardUsed !== 'boolean' ||
      (h.pendingRequestId != null && !id(h.pendingRequestId))) return false;
  const dealt = [...h.deck,...h.board];
  for (const p of positions) {
    const s = h.seats.find(s => s?.pos === p);
    if (!s || ![s.stack,s.startStack,s.contributed,s.totalContrib].every(chips) || !cards(s.holeCards) || !sized(s.holeCards,2) ||
        ![s.hasActed,s.allIn,s.folded].every(b => typeof b === 'boolean')) return false;
    dealt.push(...s.holeCards);
  }
  return dealt.length <= 52 && new Set(dealt).size === dealt.length && Array.isArray(h.actions) && h.actions.length <= 2048 &&
    h.turnSeq === h.actions.length+1 && h.actions.every((a,i) => snapshot(a) && a.seq === i+1 && positions.includes(a.pos) &&
      Object.hasOwn(boardSize,a.street) && chips(a.amount) && ['check','fold','call','bet','raise','allin'].includes(a.action));
}
async function get(db,owner) {
  const row = await readDoc(ref(db,owner));
  if (!row) return {version:'',hand:null};
  if (row.handId) {
    // A client may have archived the result and crashed just before clearing its live slot.
    const saved = await db.collection('poker_hands').where({owner,handKey:row.handId.toLowerCase()}).limit(1).get();
    if (saved.data.length) return {version:row.version,hand:null};
  }
  return {version:row.version,hand:row.json ? JSON.parse(row.json) : null};
}
async function put(db,owner,{base,writer,seq,hand}) {
  const malformed = () => { throw new AccountError(400,'牌局进度格式无效。'); };
  if (!id(writer) || !Number.isSafeInteger(seq) || seq < 1 || typeof base !== 'string' || base.length > 64) malformed();
  if (hand !== null && !validHand(hand)) malformed();
  const json = hand && JSON.stringify(hand);
  if (json && Buffer.byteLength(json) > 256*1024) throw new AccountError(413,'牌局进度超过云端大小限制。');
  const version = `${writer}:${seq}`;
  return db.runTransaction(async tx => {
    const slot = ref(tx,owner), row = await readDoc(slot);
    if (row?.version === version) return {version}; // an earlier write lost its acknowledgement
    if ((row?.version || '') !== base && !(row?.writer === writer && row.seq < seq)) {
      throw new AccountError(409,'其他设备已更新牌局，请重新读取进度。');
    }
    // Keep a version even after clearing: an old offline update cannot resurrect a hand.
    await slot.set({data:{owner,userId:userId(owner),base,writer,seq,version,handId:hand?.handId || '',json}});
    return {version};
  });
}
module.exports = {get,put};
