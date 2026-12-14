// A completed view is not a receipt. Keep its ID until the pinned account's
// claim is acknowledged, including when the page is closed mid-request.
const key = tag => `poker:ad-claim:v1:${tag}`;
const beginKey = tag => `poker:ad-begin:v1:${tag}`;
const starting = new Set(); // An old page may still be awaiting begin when its replacement mounts.
const validId = id => typeof id === 'string' && /^[0-9a-f]{48}$/.test(id);
const terminal = e => [400,403,404,409,410,429].includes(e?.status);
const attemptId = () => Array.from({length:32}, () => Math.floor(Math.random()*16).toString(16)).join('');
const unsaved = new Map(); // Keep a completed close recoverable if local storage is temporarily full.
const empty = {adTag:'',adEnabled:false,adRemaining:0,adBusy:false,adPending:false,adMessage:''};

function rewarded(service, sdk, render, refreshWallet) {
  let tag = '', active = null, statusVersion = 0, visible = true, disposed = false;
  const state = {...empty};
  function patch(values) {
    Object.assign(state, values);
    if (!disposed) render(values);
  }
  const current = owner => !disposed && owner && owner === tag && owner === service.currentTag();
  function live(op) {
    if (disposed || active !== op) return false;
    if (current(op.tag)) return true;
    owner(''); // Identity was lost during an SDK callback or an in-flight request.
    return false;
  }
  function pending() {
    const id = unsaved.get(tag) || sdk.getStorageSync(key(tag));
    if (id && !validId(id)) throw Error('待确认记录无效。');
    return id || '';
  }
  function detach(op) {
    const ad = op.ad;
    if (!ad) return;
    op.ad = null;
    try { ad.offClose(op.close); } catch (_) {}
    try { ad.offError(op.error); } catch (_) {}
    try { if (ad.destroy) ad.destroy(); } catch (_) {}
  }
  function cancel(op) {
    if (op.intentId && !op.cancelled && op.tag === service.currentTag()) {
      op.cancelled = true;
      service.api('ad-cancel',{intentId:op.intentId},op.tag).catch(() => {});
    }
  }
  function stop(message = '') {
    const op = active;
    if (!op) return;
    active = null;
    detach(op);
    if (!op.completed) cancel(op);
    patch({adBusy:false,adMessage:message});
  }
  function owner(next) {
    if (next === tag) return;
    stop();
    tag = next; ++statusVersion;
    patch({...empty,adTag:tag});
  }
  async function status() {
    const who = tag, version = ++statusVersion;
    if (!current(who) || !sdk) return;
    try {
      patch({adPending:Boolean(pending())});
      if (!sdk.createRewardedVideoAd) return;
      const s = await service.api('ad-status',{},who);
      if (version !== statusVersion || !current(who)) return;
      patch({adEnabled:s.enabled === true && s.reward === 10 && s.limit === 3 &&
        Number.isInteger(s.remaining) && s.remaining >= 0 && s.remaining <= 3,adRemaining:s.remaining});
    } catch (e) {
      if (version !== statusVersion) return;
      if (e?.status === 401 || !current(who)) owner('');
      else patch({adEnabled:false});
    }
  }
  async function claim(op) {
    const id = op.intentId;
    try {
      if (unsaved.get(op.tag) === id) {
        sdk.setStorageSync(key(op.tag),id);
        unsaved.delete(op.tag);
      }
      const ack = await service.api('ad-claim',{intentId:id},op.tag);
      if (ack?.granted !== 10 || typeof ack.already !== 'boolean') throw Error('未取得回执');
    } catch (e) {
      if (!live(op)) return;
      if (e?.status === 401) { owner(''); return; }
      if (!terminal(e)) {
        stop('尚未确认到账，请重试确认原记录。');
        return;
      }
      return finishClaim(op, false);
    }
    if (live(op)) return finishClaim(op, true);
  }
  async function finishClaim(op, success) {
    let message = success ? '已确认到账 10 训练币。' : '本次记录无法领取。';
    try {
      if (sdk.getStorageSync(key(op.tag)) === op.intentId) sdk.removeStorageSync(key(op.tag));
      patch({adPending:false});
    } catch (_) { message += '本机记录未清除，可再次确认。'; }
    patch({adEnabled:false});
    stop(message);
    await Promise.all([status(),success && visible && refreshWallet(op.tag)]);
  }
  function confirm() {
    if (active || !visible || !current(tag) || !sdk) return;
    let id;
    try { id = pending(); } catch (_) { return; }
    if (!id) return;
    const op = active = {tag,intentId:id,completed:true};
    patch({adBusy:true,adPending:true,adMessage:''});
    return claim(op);
  }
  async function begin(op) {
    const slot = beginKey(op.tag);
    starting.add(op.tag);
    try {
      const saved = sdk.getStorageSync(slot);
      const id = typeof saved === 'string' && /^[0-9a-f]{32}$/.test(saved) ? saved : attemptId();
      if (id !== saved) sdk.setStorageSync(slot,id);
      const res = await service.api('ad-begin',{attemptId:id},op.tag);
      if (!validId(res?.intentId)) throw Error('未取得观看编号');
      op.intentId = res.intentId;
      sdk.removeStorageSync(slot);
      return res.adUnitId;
    } catch (e) {
      // No acknowledgement: only a later user tap may replay this start, never a claim.
      if (terminal(e)) sdk.removeStorageSync(slot);
      throw e;
    } finally { starting.delete(op.tag); }
  }
  async function watch() {
    if (active || starting.has(tag) || !visible || !current(tag) || !state.adEnabled || !state.adRemaining) return;
    try { if (pending()) { patch({adPending:true}); return; } }
    catch (_) { patch({adEnabled:false}); return; }
    const op = active = {tag};
    patch({adBusy:true,adMessage:''});
    try {
      const adUnitId = await begin(op);
      if (!live(op)) { cancel(op); return; }
      if (op.interrupted) { stop(); return; }
      if (typeof adUnitId !== 'string' || !adUnitId) throw Error('无广告单元');
      const ad = op.ad = sdk.createRewardedVideoAd({adUnitId,multiton:true});
      op.error = () => { if (live(op) && !op.completed) stop('视频暂不可用，可稍后重试。'); };
      op.close = result => {
        if (!live(op) || op.completed) return;
        if (!op.showing || result?.isEnded !== true) { stop('未完整观看，不发放训练币。'); return; }
        op.completed = true;
        detach(op);
        unsaved.set(op.tag,op.intentId);
        patch({adPending:true});
        return claim(op);
      };
      ad.onError(op.error); ad.onClose(op.close);
      await ad.load();
      if (!live(op)) return;
      if (op.interrupted) { stop(); return; }
      op.showing = true;
      await ad.show(); // Resolution means shown, not finished. Wait for this instance's close.
    } catch (e) {
      if (!live(op) || op.completed) return;
      if (e?.status === 401) { owner(''); return; }
      stop('视频暂不可用，可稍后重试。');
      if (e?.status) await status();
    }
  }
  return {owner,status,watch,confirm,show() { visible = true; },hide() {
    visible = false;
    if (active && !active.showing && !active.completed) active.interrupted = true;
  },dispose() { disposed = true; stop(); }};
}
module.exports = {rewarded,empty};
