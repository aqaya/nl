'use strict';
const {randomBytes} = require('node:crypto');
const {AccountError,readDoc,walletRef,dayKey,userId} = require('./account');

const REWARD = 10, LIMIT = 3, TTL = 10 * 60_000, DAY = 86_400_000;
const adRef = (db,owner) => db.collection('poker_rewarded').doc(userId(owner));
function adUnit() {
  const id = process.env.POKER_REWARDED_AD_UNIT_ID;
  return /^adunit-[0-9a-f]{16}$/.test(id) ? id : null;
}
function requireUnit() {
  const id = adUnit();
  if (!id) throw new AccountError(503,'激励视频尚未开放。');
  return id;
}
function inputId(input,key,pattern) {
  if (Object.keys(input).length !== 1 || typeof input[key] !== 'string' || !pattern.test(input[key]))
    throw new AccountError(400,'广告请求参数无效。');
  return input[key];
}
async function readState(ref,owner) {
  const row = await readDoc(ref);
  if (!row) return {owner,attemptId:null,pending:null,receipts:[]};
  if (row.owner !== owner || !Array.isArray(row.receipts)) throw new AccountError(503,'广告奖励记录不可用。');
  return {owner,attemptId:row.attemptId,pending:row.pending,receipts:row.receipts};
}
function windowAt(state,now) {
  const today = dayKey(now), yesterday = dayKey(now-DAY);
  state.receipts = state.receipts.filter(r => r.day === today || r.day === yesterday);
  return {today,remaining:LIMIT-state.receipts.filter(r => r.day === today).length};
}
function checkQuota(remaining) {
  if (remaining <= 0) throw new AccountError(429,'今日广告奖励已领完。');
}
async function status(db,owner,input) {
  if (Object.keys(input).length) throw new AccountError(400,'广告状态请求无需参数。');
  if (!adUnit()) return {enabled:false,remaining:0,reward:REWARD,limit:LIMIT};
  const state = await readState(adRef(db,owner),owner);
  return {enabled:true,remaining:windowAt(state,Date.now()).remaining,reward:REWARD,limit:LIMIT};
}
async function begin(db,owner,input) {
  const attemptId = inputId(input,'attemptId',/^[0-9a-f]{32}$/);
  requireUnit(); // A disabled installation need not provision the collection.
  return db.runTransaction(async tx => {
    const ref = adRef(tx,owner), state = await readState(ref,owner);
    const now = Date.now(), adUnitId = requireUnit(), {today,remaining} = windowAt(state,now);
    checkQuota(remaining);
    const p = state.pending;
    if (p && p.expiresAt > now && p.adUnitId === adUnitId) {
      if (state.attemptId === attemptId) return {intentId:p.intentId,adUnitId};
      throw new AccountError(409,'已有进行中的广告。');
    }
    if (state.attemptId === attemptId || state.receipts.some(r => r.attemptId === attemptId))
      throw new AccountError(409,'本次广告尝试已结束。');
    const intentId = randomBytes(24).toString('hex');
    const midnight = Date.parse(`${today}T00:00:00+08:00`) + DAY;
    state.attemptId = attemptId;
    state.pending = {intentId,adUnitId,expiresAt:Math.min(now+TTL,midnight)};
    await ref.set({data:state});
    return {intentId,adUnitId};
  });
}
async function cancel(db,owner,input) {
  const intentId = inputId(input,'intentId',/^[0-9a-f]{48}$/);
  return db.runTransaction(async tx => {
    const ref = adRef(tx,owner), state = await readState(ref,owner);
    if (state.pending?.intentId === intentId) {
      windowAt(state,Date.now());
      state.pending = null;
      await ref.set({data:state});
    }
    return {ok:true};
  });
}
// Without trusted SSV, claim is a client completion signal, not proof of viewing.
async function claim(db,owner,input) {
  const intentId = inputId(input,'intentId',/^[0-9a-f]{48}$/);
  return db.runTransaction(async tx => {
    const ref = adRef(tx,owner), state = await readState(ref,owner);
    const now = Date.now(), {today,remaining} = windowAt(state,now);
    if (state.receipts.some(r => r.intentId === intentId)) return {granted:REWARD,already:true};
    const unit = adUnit(), p = state.pending;
    if (!unit) throw new AccountError(410,'广告奖励已关闭，本次未入账。');
    if (!p || p.intentId !== intentId || p.adUnitId !== unit)
      throw new AccountError(409,'广告意图已失效或不匹配。');
    checkQuota(remaining);
    const wallet = walletRef(tx,owner), w = await readDoc(wallet);
    // Wallet reads can block on a concurrent check-in, even across midnight.
    if (p.expiresAt <= Date.now()) throw new AccountError(409,'广告意图已过期。');
    if (w && w.owner !== owner) throw new AccountError(503,'钱包记录不可用。');
    const balance = (w?.balance ?? 0) + REWARD;
    if (w) await wallet.update({data:{balance}});
    else await wallet.set({data:{owner,balance}});
    state.receipts.push({day:today,intentId,attemptId:state.attemptId});
    state.pending = null;
    await ref.set({data:state});
    return {granted:REWARD,already:false};
  });
}
module.exports = {status,begin,cancel,claim};
