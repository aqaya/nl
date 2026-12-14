'use strict';
const {randomInt, randomUUID} = require('node:crypto');
const {abBuildDeck} = require('./lib/cards');
const {POS, STACKS, chooseSeat, createHand, limits, legalAction, perspective, act, resign} = require('./lib/arena');
const {localDecision} = require('./lib/arena-policy');
const {AccountError, readDoc, userId} = require('./account');
const {hash} = require('./prefs');
const {modelConfigIssue, modelTimeoutMs} = require('./ai');
const {id, ownerId, exact} = require('./history-validation');
const {saveFeedback} = require('./history');

const TURN = 30000, CARD = 60000;
const slot = (db, owner) => db.collection('poker_live').doc(hash(`table:${owner}`));
const receipt = (db, owner, rid) => db.collection('poker_live').doc(hash(JSON.stringify(['table-command',owner,rid.toLowerCase()])));
const bad = () => { throw new AccountError(400, '牌桌命令或行动尺度无效。'); };
const conflict = () => { throw new AccountError(409, '牌桌状态已变更，请重新读取。'); };
const retry = () => { throw new AccountError(503, '云端操作尚未完成，请使用原请求编号重试。'); };
const moves = ['fold','check','call','bet','raise','allin'];
const fields = {
  'table-get': [], 'table-start': ['version','requestId','stack','seatMode'],
  'table-act': ['version','requestId','handId','action','amount'],
  'table-next': ['version','requestId','handId'], 'table-end': ['version','requestId','handId'],
};
function validate(owner, route, input) {
  if (!ownerId(owner) || !Object.hasOwn(fields,route) || !exact(input,fields[route])) bad();
  if (route === 'table-get') return;
  if (!id(input.requestId) || typeof input.version !== 'string' || input.version.length > 64) bad();
  if (route === 'table-start') {
    if (!STACKS.includes(input.stack) || !['random','sequential',...POS].includes(input.seatMode)) bad();
  } else if (!id(input.handId)) bad();
  if (route === 'table-act' && (!moves.includes(input.action) || !Number.isFinite(input.amount) || input.amount < 0)) bad();
}
function deal() {
  const deck = abBuildDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
function arm(h, awaitingCoach = false) {
  h.turnSeq = h.actions.length + 1;
  const botTurn = modelTimeoutMs + 10000 + (awaitingCoach ? modelTimeoutMs : 0);
  h.deadline = h.result ? 0 : Date.now() + (h.actor === h.heroPos ? TURN : botTurn);
  // Independent of the polling device/requestId. Concurrent dispatches of this
  // turn buy at most one inference via ai.js's durable reservation.
  h.decisionId = !h.result && h.actor !== h.heroPos ? randomUUID() : null;
}
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k]]));
function view(row) {
  if (!row) return {version:'', hand:null};
  const h = JSON.parse(row.json);
  return {version:row.version, hand:{...pick(h,['handId','startedAt','heroPos','street','actor','board','pot','highBet','minRaise','turnSeq','deadline','timeCardUsed']),
    seats:h.seats.map(s => ({...pick(s,['pos','startStack','stack','contributed','totalContrib','folded','allIn','hasActed']), holeCards:s.pos === h.heroPos ? s.holeCards : []})),
    actions:h.actions.map(a => pick(a,['seq','street','pos','action','amount','source','board','pot','stacks'])),
    result:h.result && pick(h.result,['handId','startedAt','endedAt','heroPos','net','pot','board','winners','payouts','pots','reason','blinds'])}};
}
function validateMove(h, {action, amount}) {
  const {call, min, max, canRaise} = limits(h);
  if (action === 'call' && call && (amount === 0 || amount === call)) return;
  if (action === (call ? 'fold' : 'check') && amount === 0) return;
  if (canRaise && action === 'allin' && (amount === 0 || amount === max)) return;
  if (canRaise && action === (h.highBet ? 'raise' : 'bet') && amount >= Math.min(min,max) && amount <= max && Number.isInteger(amount * 10)) return;
  bad();
}
const modelRequest = (kind, h, ctx, requestId, actual) => ({kind, handId:h.handId, seq:ctx.history.length+1, requestId,
  prompt:JSON.stringify(actual ? {perspective:ctx, actual:pick(actual,['action','amount'])} : ctx)});
const localNote = (h, step, row) => ({handId:h.handId, seq:step.seq, requestId:step.requestId, status:'ok', ...row});
// Two-phase publication: a committed terminal snapshot is an outbox. Never
// replace it until the immutable history writer acknowledges that exact hand.
async function publish({db,openid,history}, row) {
  if (!row?.pendingArchive) return;
  const h = JSON.parse(row.json);
  if ((await history(db,openid,'save',h.result))?.saved !== true) retry();
  await db.runTransaction(async tx => {
    const ref = slot(tx,openid), current = await readDoc(ref);
    if (current?.version === row.version && current.pendingArchive) await ref.update({data:{pendingArchive:false}});
  });
}
async function table(deps, route, input) {
  const {db,openid,ai} = deps;
  validate(openid,route,input);
  if (route === 'table-get' || route === 'table-start') {
    const row = await readDoc(slot(db,openid));
    if (route === 'table-get') {
      // The terminal view remains available even if the archive is temporarily down.
      if (row?.pendingArchive) { try { await publish(deps,row); } catch { /* next get/start/command retries */ } }
      return view(row);
    }
    await publish(deps,row);
  }
  const fingerprint = hash(JSON.stringify([route,...fields[route].filter(k=>k !== 'requestId').map(k=>input[k])]));
  // Optional decision is prepared from a versioned snapshot. Recheck *both*
  // the receipt and version in the final transaction, including on SDK retries.
  const apply = decision => db.runTransaction(async tx => {
    const ref = slot(tx,openid), ack = receipt(tx,openid,input.requestId);
    let row = await readDoc(ref);
    const prior = await readDoc(ack);
    if (prior) {
      if (prior.fingerprint !== fingerprint) conflict();
      return {row, coach:prior.coach, note:prior.note}; // return current view, never rewind a client
    }
    if ((row?.version || '') !== input.version) conflict();
    let fallback;
    let h = row && JSON.parse(row.json), nextPos = row?.nextPos || null, changed = true, coach = null, note = null;
    if (route === 'table-start') {
      if (h && (!h.result || row.pendingArchive)) conflict();
      const seat = chooseSeat(input.seatMode,nextPos,() => randomInt(6) / 6);
      h = createHand({heroPos:seat.pos, stack:input.stack, deck:deal(), handId:randomUUID()});
      nextPos = seat.next;
      arm(h);
    } else {
      if (!h || h.handId !== input.handId || h.result) conflict();
      if (route === 'table-end') { resign(h); arm(h); }
      else if (h.actor === h.heroPos) {
        const now = Date.now(), extend = now >= h.deadline && !h.timeCardUsed;
        if (extend) { h.timeCardUsed = true; h.deadline += CARD; }
        if (now >= h.deadline) {
          act(h,h.actor,{action:limits(h).call ? 'fold' : 'check'},'玩家超时'); arm(h);
        } else if (route === 'table-next') changed = extend;
        else {
          validateMove(h,input);
          const ctx = perspective(h);
          const step = act(h,h.actor,input,'玩家',randomUUID());
          if (!modelConfigIssue()) coach = modelRequest('coach',h,ctx,step.requestId,step);
          else {
            const policy = localDecision(ctx), refMove = legalAction(policy,ctx.limits,ctx.highBet);
            note = localNote(h,step,{kind:'coach',comment:`实际行动 ${step.action} ${step.amount} BB；参考行动 ${refMove.action} ${refMove.amount} BB。`,rationale:policy.rationale});
          }
          arm(h, !!coach);
        }
      } else {
        if (route !== 'table-next') conflict();
        const ctx = perspective(h), expired = Date.now() >= h.deadline;
        const skipped = expired ? 'TURN_EXPIRED' : !decision ? modelConfigIssue() : null;
        if (!skipped && !decision) return {plan:modelRequest('decision',h,ctx,h.decisionId)};
        if (!expired && decision?.pending) retry();
        const remote = !expired && moves.includes(decision?.action);
        const move = remote ? decision : localDecision(ctx);
        const step = act(h,h.actor,move,remote ? '云端模型' : '云端策略',remote ? h.decisionId : randomUUID());
        if (!remote) {
          fallback = skipped || decision?.failure || 'AI_OUTPUT';
          note = localNote(h,step,{kind:'decision',rationale:move.rationale});
        }
        arm(h);
      }
    }
    if (changed) {
      row = {owner:openid,userId:userId(openid),version:randomUUID(),nextPos,json:JSON.stringify(h),pendingArchive:!!h.result};
      await ref.set({data:row});
    }
    // Even a no-op poll is idempotent across a deadline. Never store a duplicate
    // snapshot per command or use a client command ID as a model correlation ID.
    await ack.set({data:{owner:openid,fingerprint,coach,note,expiresAt:new Date(Date.now()+7*86400000)}});
    return {row,coach,note,fallback};
  });
  let done = await apply();
  if (done.plan) {
    let move;
    try { move = await ai(db,openid,done.plan); }
    catch (e) {
      const code = e?.code;
      move = {pending:code === 'AI_PENDING',failure:['AI_INPUT','AI_OFFLINE','AI_QUOTA','AI_CONFLICT','AI_TIMEOUT','AI_OUTPUT'].includes(code) ? code : 'AI_UNAVAILABLE'};
    }
    done = await apply(move || {});
  }
  if (done.fallback) console.warn('POKER_AI_FALLBACK',done.fallback);
  if (done.note) {
    await saveFeedback(db,openid,done.note);
    await receipt(db,openid,input.requestId).update({data:{note:null}});
  }
  if (done.coach) {
    // Durable until acknowledged. ai.js deduplicates by the committed step ID,
    // including a retry after loss of the response or a function restart.
    try { await ai(db,openid,pick(done.coach,['kind','handId','seq','prompt','requestId'])); }
    catch (e) {
      if (!['AI_QUOTA','AI_MODEL','AI_OFFLINE','AI_OUTPUT','AI_TIMEOUT','AI_UNAVAILABLE','AI_INPUT'].includes(e?.code)) retry();
    }
    await receipt(db,openid,input.requestId).update({data:{coach:null}});
  }
  await publish(deps,done.row);
  return view(done.row);
}
module.exports = {table};
