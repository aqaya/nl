// One account-scoped checkpoint, written synchronously before the next action.
// While an upload is in flight, only the newest snapshot needs to remain queued:
// it contains the full action history. The server compares versions across devices.
const service = require('./service');
const {uuid} = require('./arena');
const workers = new Map(), openings = new Map();
const key = tag => `poker:live:v1:${tag}`;
const error = (status,message) => Object.assign(Error(message),{status});
const conflict = () => error(409,'其他设备已更新牌局，请重新读取进度。');
function owner(tag) {
  if (!tag || service.currentTag() !== tag) throw error(401,'请先登录原微信账号。');
}
function load(tag) { owner(tag); return wx.getStorageSync(key(tag)) || null; }
function store(tag,row) {
  owner(tag);
  try { wx.setStorageSync(key(tag),row); }
  catch { throw error(507,'无法在本机保存牌局进度，请检查可用空间。'); }
}
async function flush(tag) {
  owner(tag);
  for (;;) {
    const row = load(tag);
    if (!row) return;
    if (row.blocked) throw conflict();
    if (!row.dirty) return;
    let ack;
    try { ack = await service.api('live-put',{base:row.base,writer:row.writer,seq:row.seq,hand:row.hand},tag); }
    catch (e) {
      if (e.status === 409) store(tag,{...load(tag),blocked:true});
      throw e;
    }
    const latest = load(tag);
    if (!latest || latest.writer !== row.writer) return;
    const done = latest.seq === row.seq;
    store(tag,{...latest,base:ack.version,dirty:!done});
    if (done) return;
  }
}
// Serialize uploads per account; the server is idempotent for a repeated version.
function flushQueued(tag) {
  const previous = workers.get(tag) || Promise.resolve();
  const work = previous.then(() => flush(tag));
  workers.set(tag,work.catch(() => {}));
  return work;
}
function open(tag) {
  owner(tag);
  if (!openings.has(tag)) openings.set(tag,Promise.resolve().then(() => restore(tag)).finally(() => openings.delete(tag)));
  return openings.get(tag);
}
async function restore(tag) {
  const before = load(tag);
  let remote;
  try {
    // A previous conflict is settled by the server: drop the stale local copy and resync.
    if (before?.blocked) store(tag,{...before,blocked:false,dirty:false});
    else if (before?.dirty) await flushQueued(tag);
    remote = await service.api('live-get',{},tag);
    if (typeof remote?.version !== 'string' || remote.hand === undefined) throw error(502,'云端牌局进度格式错误。');
  } catch (e) {
    // A rejected credential, a stale revision or a malformed answer is not an outage.
    const hard = e.status === 409 || e.status === 502 || Boolean(e.status && e.status < 500);
    const cached = load(tag);
    if (hard || !cached || cached.blocked) throw e;
    return {hand:resumeHand(tag,cached),offline:true};
  }
  const after = load(tag);
  // A local action during the request is newer than this answer: never downgrade it.
  if (after && before && after.seq !== before.seq) return {hand:resumeHand(tag,after)};
  const row = after || {};
  store(tag,{base:remote.version,writer:typeof row.writer === 'string' ? row.writer : uuid(),
    seq:Number.isSafeInteger(row.seq) ? row.seq : 0,dirty:false,hand:remote.hand});
  return {hand:resumeHand(tag,load(tag))};
}
function resumeHand(tag,row) {
  // Covers a power loss between enqueueing settlement and clearing the slot.
  if (row?.hand && wx.getStorageSync(`poker:pending:${tag}:${row.hand.handId}`)) return null;
  return row?.hand || null;
}
function write(tag,hand,handId) {
  const row = load(tag);
  if (!row || row.blocked) throw conflict();
  if (!hand && row.hand && row.hand.handId !== handId) throw conflict();
  const copy = hand ? JSON.parse(JSON.stringify(hand)) : null;
  const seq = Number.isSafeInteger(row.seq) ? row.seq + 1 : 1;
  store(tag,{...row,seq,dirty:true,hand:copy});
  return flushQueued(tag);
}
module.exports = {open,write,flush:flushQueued};
