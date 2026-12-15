'use strict';

const {randomUUID} = require('node:crypto');
const course = require('./lib/exercise-course');
const {validate} = require('./lib/course-key');
const {dayKey, readDoc} = require('./account');
const minute = 60000;
const validStage = n => Number.isInteger(n) && n >= 1 && n <= 8;
const slot = () => Array(8).fill(0);
// Bounded shared accounting, never a learner OPENID, session, hand or answer.
const operator = 'system:course-refill:v1';
function limit(name, fallback) {
  const raw = process.env[name];
  return raw === undefined ? fallback : /^(?:0|[1-9]\d{0,2})$/.test(raw) && +raw <= 100 ? +raw : 0;
}
function limits() {
  return {daily:limit('POKER_COURSE_REFILL_DAILY_LIMIT',4), stage:limit('POKER_COURSE_REFILL_STAGE_LIMIT',2)};
}
const enabled = caps => caps.daily > 0 && caps.stage > 0;
const fresh = () => ({day:'', counts:slot(), demand:slot(), cool:slot(), busyUntil:0, requestId:''});

function authorPrompt(plan) {
  const options = plan.stage === 8 ? '顺序恰好五项：翻前[三种开池尺度]；翻牌、转牌各[过牌,下注1,下注2]；转牌过回后河牌面对领打[弃牌,跟注,加注]；转牌下注被跟后河牌对方过牌[过牌,下注1,下注2]。每项三个对比，仅依据该步已知信息，不假定其他街的具体尺度。' :
    plan.stage === 4 ? '仅一项，选项为[弃牌,跟注]。扣除死牌统计等频组合，平局计半，与跟注成本/(下注前底池+2倍下注额)比较；下注额四舍五入到0.1BB且至少1BB。' :
    '仅一项，选项为[过牌,下注1,下注2]，下注尺度按 menus 原顺序。';
  const stack = plan.stage === 8 ? '150BB' : plan.stage === 6 ? 'depth BB' : '100BB';
  return course.questionPrompt(plan,true) + `\n盲注0.5/1，无前注、无抽水，起始有效筹码${stack}。` +
    'answerKey 是数组，每项恰含 recommended（从0起的整数选项下标）、explanation（推荐依据）、comparisons（按选项顺序每项一个字符串，说明为何选或不选）、takeaway（可迁移要点）。' +
    options + ' 用中文结合本题底牌、牌面和行动解释推荐：指出哪些具体组合愿意继续或会弃牌，并说明另一选择在什么条件下更合适。依据不超过80字，对比每项不超过60字，要点不超过40字；四步题按街简明作答。输出紧凑 JSON，2048 tokens、8192字节以内，不写推理过程。';
}
function solvedPair(plan, text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) throw Error('Invalid author reply size');
  const trimmed = text.trim(), fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  const obj = JSON.parse(fence ? fence[1] : trimmed);
  if (!obj || Object.keys(obj).length !== 2 || !Object.hasOwn(obj,'question') || !Object.hasOwn(obj,'answerKey')) throw Error('Invalid author reply');
  const state = course.deal(plan,JSON.stringify(obj.question));
  return {question:state.hand,answerKey:validate(state,obj.answerKey)};
}

// mutate(fn) runs one *synchronous*, side-effect-free state transition in a
// transaction. Undefined means no write. Both adapters commit before dispatch.
function createRefill({mutate, infer, bank, clock = Date.now, caps = limits()}) {
  async function markLow(stage) {
    if (!enabled(caps) || !validStage(stage)) return;
    await mutate(old => {
      const s = old ?? fresh(), now = clock(), i = stage-1;
      if (s.demand[i] && now - s.demand[i] < 6*60*minute) return;
      s.demand[i] = now;
      return {state:s};
    }, {create:true});
  }
  async function runOne({startBy = Infinity} = {}) {
    if (!enabled(caps) || clock() > startBy) return 'idle';
    const requestId = randomUUID();
    const stage = await mutate(s => {
      const now = clock(), day = dayKey(now);
      if (!s || now > startBy || now < s.busyUntil || day < s.day) return;
      if (day !== s.day) { s.day = day; s.counts = slot(); }
      if (s.counts.reduce((a,b) => a+b, 0) >= caps.daily) return;
      let i = -1;
      for (let n = 0; n < 8; n++) {
        if (s.demand[n] && now - s.demand[n] < 6*60*minute && s.counts[n] < caps.stage &&
            now >= s.cool[n] && (i < 0 || s.demand[n] < s.demand[i])) i = n;
      }
      if (i < 0) return;
      // Burn both the signal and the attempt before any network I/O. After a
      // crash we never redispatch this claim, even if its outcome is unknown.
      s.demand[i] = 0; s.counts[i]++; s.requestId = requestId;
      s.busyUntil = now + 2*minute; s.cool[i] = now + 15*minute;
      s.last = {stage:i+1, at:now, result:'reserved'};
      return {state:s, value:i+1};
    });
    if (!stage) return 'idle';
    let result = 'failed';
    try {
      const plan = course.prepare({stage});
      if (clock() <= startBy) {
        const {question,answerKey} = solvedPair(plan,await infer(authorPrompt(plan), requestId));
        result = await bank.add(stage, question, answerKey) ? 'inserted' : 'duplicate';
      } else result = 'deferred';
    } catch { /* No prompt, owner or provider response in diagnostics. */ }
    await mutate(s => {
      if (s?.requestId !== requestId) return; // stale finalizer cannot release another lease
      const now = clock();
      s.requestId = ''; s.busyUntil = now + minute;
      if (result === 'inserted') { s.cool[stage-1] = now + minute; s.demand[stage-1] = 0; }
      s.last = {stage, at:now, result};
      return {state:s};
    });
    return result;
  }
  return {markLow, runOne};
}

function cloudMutate(db) {
  return fn => db.runTransaction(async tx => {
    const ref = tx.collection('poker_course_refill').doc('scheduler-v1');
    const row = await readDoc(ref);
    if (row !== null && !row?.state) throw Error('COURSE_REFILL_STATE');
    const update = fn(row?.state);
    if (update) await ref.set({data:{state:update.state}});
    return update?.value;
  });
}
// The owner argument is intentionally ignored; no learner identifiers enter a
// demand document, model input, operator quota or timer response.
function markCloudLow(db, stage, _owner) {
  return createRefill({mutate:cloudMutate(db)}).markLow(stage);
}
function drainCloudRefill(db, {startBy, ai = require('./ai').ai, bank = require('./course-bank').createCloudBank(db)} = {}) {
  return createRefill({mutate:cloudMutate(db), bank,
    infer:async (prompt, requestId) => (await ai(db,operator,{kind:'exercise', prompt, requestId})).text}).runOne({startBy});
}
module.exports = {markCloudLow, drainCloudRefill, createRefill, limits};
