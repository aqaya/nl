'use strict';
const {randomBytes} = require('node:crypto');
const {hash} = require('./prefs');
const accountTag = openid => hash(`wx:${openid}`);
const DAY_MS = 86400000, REWARD = 20;
const USERS = 'poker_users';
const dayKey = now => new Date(now + 8 * 3600000).toISOString().slice(0,10);
class AccountError extends Error {
  constructor(status,message) { super(message); this.status = status; }
}
// The wx SDK may return null, [], or a missing-document error. Other database
// failures must not be interpreted as a new wallet/session/checkpoint.
async function readDoc(ref) {
  try {
    const {data} = await ref.get();
    return Array.isArray(data) ? data[0] || null : data;
  } catch (e) {
    if (e?.code === 'DATABASE_DOCUMENT_NOT_EXIST' || /document(?: with (?:_id|id) [\w"'-]+)? (?:does not exist|not exists?|not found)\b/i.test(e?.errMsg || e?.message || '')) return null;
    throw e;
  }
}
const sessionRef = (db,token) => db.collection('poker_sessions').doc(hash(`session:${token}`));
const userId = owner => hash(`user:${owner}`);
const userRef = (db,owner) => db.collection(USERS).doc(userId(owner));
async function authenticate(db,openid,token) {
  const fail = () => { throw new AccountError(401,'登录已失效，请重新登录微信账号。'); };
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) fail();
  const row = await readDoc(sessionRef(db,token));
  if (!row || row.owner !== openid || !(new Date(row.expiresAt).getTime() > Date.now())) fail();
}
const cleanNickname = v => {
  if (typeof v !== 'string' || v.trim().length > 32) throw new AccountError(400,'昵称无效。');
  return v.trim();
};
const cleanAvatar = v => {
  if (typeof v !== 'string' || Buffer.byteLength(v) > 1024 || !/^(https?|wxfile):\/\//.test(v)) throw new AccountError(400,'头像地址无效。');
  return v;
};
async function updateProfile(db,openid,{nickname,avatar}) {
  const name = cleanNickname(nickname), picture = avatar === undefined ? undefined : cleanAvatar(avatar);
  const ref = userRef(db,openid), row = await readDoc(ref);
  if (!row) await register(db,openid,{nickname:name});
  const current = row || await readDoc(ref);
  const profile = {nickname:name, avatar: picture === undefined ? (typeof current?.avatar === 'string' ? current.avatar : '') : picture};
  await ref.set({data:{...current, ...profile, updatedAt:new Date().toISOString()}});
  return {profile};
}
// The user table records every login: it is created on the first wx.login and
// keeps the registration time, the last login and the self-declared nickname.
async function register(db,openid,input = {}) {
  const ref = userRef(db,openid), row = await readDoc(ref), now = new Date().toISOString();
  const nickname = input.nickname === undefined ? (typeof row?.nickname === 'string' ? row.nickname : '') : cleanNickname(input.nickname);
  const avatar = input.avatar === undefined ? (typeof row?.avatar === 'string' ? row.avatar : '') : cleanAvatar(input.avatar);
  const doc = {
    owner: openid, account: accountTag(openid), nickname, avatar,
    registeredAt: typeof row?.registeredAt === 'string' ? row.registeredAt : now,
    lastLoginAt: now, updatedAt: now,
    loginCount: (Number.isSafeInteger(row?.loginCount) ? row.loginCount : 0) + 1,
  };
  await ref.set({data:doc});
  return doc;
}
async function userOf(db,openid) {
  const row = await readDoc(userRef(db,openid));
  return {
    nickname: typeof row?.nickname === 'string' ? row.nickname : '',
    avatar: typeof row?.avatar === 'string' ? row.avatar : '',
    registeredAt: typeof row?.registeredAt === 'string' ? row.registeredAt : '',
    lastLoginAt: typeof row?.lastLoginAt === 'string' ? row.lastLoginAt : '',
    loginCount: Number.isSafeInteger(row?.loginCount) ? row.loginCount : 0,
  };
}
const walletRef = (db,owner) => db.collection('poker_wallet').doc(hash(`wallet:${owner}`));
async function account(db,openid) {
  const [profile,w] = await Promise.all([userOf(db,openid),readDoc(walletRef(db,openid))]);
  const day = dayKey(Date.now()), checkedIn = w?.lastDay === day;
  return {account:accountTag(openid),profile,wallet:{day,checkedIn,
    balance:w?.balance || 0,streak:w?.streak || 0,lastDay:w?.lastDay || '',grantedToday:checkedIn ? REWARD : 0}};
}
async function checkin(db,openid,now = Date.now()) {
  const day = dayKey(now);
  return db.runTransaction(async tx => {
    const ref = walletRef(tx,openid), w = await readDoc(ref);
    if (w?.lastDay === day) return {balance:w.balance,granted:0,streak:w.streak,already:true,day};
    const balance = (w?.balance || 0) + REWARD, streak = w?.lastDay === dayKey(now-DAY_MS) ? w.streak+1 : 1;
    await ref.set({data:{owner:openid,balance,streak,lastDay:day}});
    return {balance,granted:REWARD,streak,already:false,day};
  });
}
async function login(db,openid,input) {
  // Client explicitly calls wx.login. The identity proof for this CloudBase
  // flow is the platform-attached OPENID, never an event field or the code.
  if (typeof input.code !== 'string' || !input.code.trim() || input.code.length > 512) throw new AccountError(400,'未取得微信登录凭据。');
  const nickname = input.nickname === undefined ? undefined : cleanNickname(input.nickname);
  await register(db,openid,{nickname});
  const info = await account(db,openid), token = randomBytes(24).toString('hex'), expiresAt = Date.now()+30*DAY_MS;
  await sessionRef(db,token).set({data:{owner:openid,expiresAt:new Date(expiresAt)}});
  return {...info,token,expiresAt};
}
async function logout(db,token) {
  await sessionRef(db,token).remove();
  return {ok:true};
}
module.exports = {login,logout,authenticate,account,accountTag,userId,checkin,updateProfile,register,userOf,readDoc,walletRef,dayKey,AccountError,USERS};
