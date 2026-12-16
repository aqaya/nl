'use strict';
// Private session journal. Transaction callbacks only inspect and change local data;
// the model adapter runs outside them and must deduplicate by the reserved modelId.
const {randomUUID} = require('node:crypto');
const {hash} = require('./prefs');
const {exact, id:uuid, ownerId} = require('./history-validation');
const {readDoc} = require('./account');
const courseKey = require('./lib/course-key');
const TTL = 2 * 3600000, MAX_COMMANDS = 96, MAX_CALLS = 32, MAX_ATTEMPTS = 3;
const errors = {
  INPUT: [400,'change','专项参数或行动格式无效，请修改后使用新操作编号。'],
  CONFIG: [422,'change','该桌型和位置不能在所选街形成指定的双人决策点。请选择不同位置、随机底池或改从翻后开始。'],
  MOVE: [422,'change','当前不能这样行动，请检查合法动作及本街下注总额后用新编号提交。'],
  MISSING: [404,'restart','未找到本人的专项练习，请重新开始。'],
  KEY: [410,'restart','这道题没有可用的预存解析，请重新从题库抽题。不消耗模型额度。'],
  EXPIRED: [410,'restart','专项练习已过期，请开始新题。'],
  VERSION: [409,'get','状态已变更，请重新读取专项练习。'],
  CONFLICT: [409,'get','编号已用于不同操作或配置，请重新读取专项练习。'],
  BUSY: [409,'original','另一个操作未确认；请在原设备用原操作编号重试，不要重复提交新操作。'],
  BANK: [503,'same','暂时无法读取专项题库，请检查云数据库 poker_course_bank 集合后点击重试；本次未调用出题模型。'],
  STORAGE_SETUP: [503,'same','当前云环境缺少专项练习集合 poker_exercises。请运营者在 poker 云函数所在环境创建该集合，禁止客户端读写，然后在本页点击重试。'],
  PENDING: [503,'same','操作结果尚未确认。请稍后在本页点击重试，系统会沿用原操作编号和参数。'],
  UNCERTAIN: [424,'restart','模型请求可能已计费但结果无法确认，本步不再调用。请手动开始新题。'],
  OUTPUT: [422,'new','模型回复不符合题目或规则，本次未推进。可用新操作编号有限重试。'],
  OFFLINE: [412,'new','练习模型未就绪，请检查模型配置或套餐授权后用新操作编号重试。'],
  QUOTA: [429,'new','模型额度已用完或被限流，请等待额度恢复后再试（新操作编号）。'],
  UPSTREAM: [502,'new','模型拒绝了本次请求，未推进练习。请检查连接或模型配置后用新操作编号重试。'],
  LIMIT: [410,'restart','本题已达到步骤、模型调用或重试上限，请开始新题。'],
  CAPACITY: [429,'later','短时间内的练习数已达上限，请稍后再开始。'],
};
class ExerciseError extends Error {
  constructor(code) { const [status,retry,message] = errors[code]; super(message); Object.assign(this,{status,code,retry}); }
}
const fail = code => { throw new ExerciseError(code); };
const fields = {start:['id','requestId','config'],get:['id'],act:['id','version','requestId','action','amount'],next:['id','version','requestId']};
const configKeys = ['seats','pot','hero','villain','street','stack','mode'];
function validate(owner, verb, b) {
  if (!ownerId(owner) || !Object.hasOwn(fields,verb) || !exact(b,fields[verb]) || !uuid(b.id) || (verb !== 'get' && !uuid(b.requestId))) fail('INPUT');
  if (verb === 'start') {
    const c = b.config;
    if (exact(c,['stage'])) {
      if (!Number.isInteger(c.stage) || c.stage < 1 || c.stage > 8) fail('INPUT');
      return;
    }
    if (!exact(c,configKeys) || ![6,9].includes(c.seats) || !['random','srp','3bet','4bet','squeeze'].includes(c.pot) ||
        ![c.hero,c.villain].every(p => typeof p === 'string' && /^[a-zA-Z0-9+]{1,8}$/.test(p)) ||
        !['preflop','flop','turn','river'].includes(c.street) || ![50,100,200].includes(c.stack) || !['single','play'].includes(c.mode)) fail('INPUT');
  } else if (verb !== 'get' && (!Number.isSafeInteger(b.version) || b.version < 1)) fail('INPUT');
  if (verb === 'act' && (b.action === 'answer' ? !Number.isInteger(b.amount) || b.amount < 0 || b.amount > 9 :
      !['check','call','fold','bet','raise','allin'].includes(b.action) || !Number.isFinite(b.amount) || b.amount < 0)) fail('INPUT');
}
function memoryStore() {
  const rows = new Map();
  return {once(owner,id,modelId,dispatch) {
    // Keep the promise on the session until publication succeeds, even if computing
    // or storing the new view fails. A retry must not redispatch a paid local call.
    const entry = rows.get(owner+'|'+id);
    if (!entry || entry.modelId !== modelId) fail('PENDING');
    return entry.answer ||= Promise.resolve().then(dispatch);
  },async transaction(owner,id,now,change) {
    const key = owner+'|'+id, entry = rows.get(key);
    if (entry && entry.expiry <= now) fail('EXPIRED');
    const {write,value} = change(entry && JSON.parse(entry.json));
    if (write) {
      if (!entry) {
        for (const [k,r] of rows) if (r.expiry <= now) rows.delete(k);
        if (rows.size >= 128) fail('CAPACITY');
      }
      const modelId = write.pending?.modelId, expiry = write.expiry;
      rows.set(key,{expiry,json:encode(write),modelId,answer:modelId && entry?.modelId === modelId ? entry.answer : null});
      if (!entry) setTimeout(() => {
        if (rows.get(key)?.expiry === expiry) rows.delete(key);
      },TTL).unref();
    }
    return value;
  }};
}
function encode(row) {
  const json = JSON.stringify(row);
  if (Buffer.byteLength(json) > 256 * 1024) fail('LIMIT');
  return json;
}
function cloudStore(db) {
  return {transaction(owner,id,now,change) {
    return db.runTransaction(async tx => {
      const coll = tx.collection('poker_exercises');
      const ref = coll.doc(hash(JSON.stringify(['session',owner,id]))), doc = await readDoc(ref);
      if (doc !== null && typeof doc?.json !== 'string') fail('PENDING');
      const existing = doc === null ? null : JSON.parse(doc.json);
      if (doc && (!existing?.ops || !Number.isSafeInteger(existing.expiry) || !Number.isSafeInteger(existing.version))) fail('PENDING');
      const {write,value} = change(existing);
      if (write) {
        if (!doc) {
          const limit = coll.doc(hash(JSON.stringify(['starts',owner]))), prior = await readDoc(limit);
          if (prior !== null && (!Number.isSafeInteger(prior?.count) || prior.count < 0 || !Number.isFinite(prior.until))) fail('PENDING');
          const current = prior && prior.until > now ? prior : {count:0,until:now+TTL};
          if (current.count >= 48) fail('CAPACITY');
          await limit.set({data:{count:current.count+1,until:current.until,expiresAt:new Date(current.until)}});
        }
        await ref.set({data:{json:encode(write),expiresAt:new Date(write.expiry)}});
      }
      return value;
    }).catch(e => {
      if (e instanceof ExerciseError) throw e;
      if ([e?.errCode,e?.code].some(code => code === 'DATABASE_COLLECTION_NOT_EXIST' || String(code) === '-502005')) fail('STORAGE_SETUP');
      console.warn('POKER_EXERCISE_STORAGE','poker_exercises',Number.isInteger(e?.errCode) ? e.errCode : 'TRANSACTION_FAILED');
      fail('PENDING');
    });
  }};
}
function createExercise({store,model,core,bank,onLow,clock = Date.now}) {
  // In-process duplicates join the original call. Cross-instance cloud replays use
  // the same durable poker_ai_ops reservation, including after a failed session write.
  const flights = new Map();
  return async function exercise(owner,verb,b) {
    validate(owner,verb,b);
    const rulesFor = course => course ? require('./lib/exercise-course') : core || require('./lib/exercise-core');
    const id = b.id.toLowerCase(), rid = b.requestId?.toLowerCase();
    const configHash = verb === 'start' && hash(JSON.stringify(b.config.stage ? ['stage',b.config.stage] : configKeys.map(k => b.config[k])));
    const fingerprint = hash(JSON.stringify([verb,b.version,b.action,b.amount,configHash]));
    const view = row => ({...rulesFor(row.course).view(row.state),id,version:row.version});
    const tx = change => store.transaction(owner,id,clock(),row => {
      if (row && row.expiry <= clock()) fail('EXPIRED');
      return change(row);
    });
    const receipt = (row,r) => r.error ? {error:r.error} : {result:view(row)};
    const finish = (row,r,state,error) => {
      row.pending = null;
      if (error) {
        r.error = errors[error][1] === 'new' && (row.attempts >= MAX_ATTEMPTS || row.calls >= MAX_CALLS) ? 'LIMIT' : error;
        row.lastError = r.error;
      }
      else { row.state = state; row.plan = null; row.version++; row.attempts = 0; row.lastError = null; }
      return {write:row,value:receipt(row,r)};
    };
    try {
      const job = await tx(row => {
        if (!row) {
          if (verb !== 'start') fail('MISSING');
          const course = Boolean(b.config.stage);
          let plan; try { plan = rulesFor(course).prepare(b.config); } catch { fail('CONFIG'); }
          row = {course,plan,configHash,state:null,version:0,expiry:clock()+TTL,ops:{},calls:0,attempts:0,pending:null};
        }
        if (row.course && row.state && row.state.phase !== 'done' && !row.answerKey) fail('KEY');
        if (verb === 'get') {
          if (!row.state) fail(row.pending ? 'PENDING' : row.lastError || 'MISSING');
          return {value:{result:view(row)}};
        }
        const prior = row.ops[rid];
        if (prior && prior.fp !== fingerprint) fail('CONFLICT');
        if (prior && row.pending?.rid !== rid) return {value:receipt(row,prior)};
        if (row.pending && row.pending.rid !== rid) fail('BUSY');
        if (verb === 'start' ? row.configHash !== configHash || row.version !== 0 : row.version !== b.version) fail('VERSION');
        const rules = rulesFor(row.course);
        const phase = row.state && rules.view(row.state).phase;
        if (verb === 'act' && phase !== 'hero' || verb === 'next' && (row.course || !['opponent','review'].includes(phase))) fail('VERSION');
        if (!prior && Object.keys(row.ops).length >= MAX_COMMANDS) fail('LIMIT');
        const r = row.ops[rid] ||= {fp:fingerprint};
        if (verb === 'act') {
          let state; try { state = rules.act(JSON.parse(JSON.stringify(row.state)),{action:b.action,amount:b.amount}); }
          catch { return finish(row,r,null,'MOVE'); }
          if (row.course && state.phase === 'review') {
            try { state = courseKey.grade(state,row.answerKey); } catch { return finish(row,r,null,'KEY'); }
          }
          return finish(row,r,state);
        }
        if (!prior) {
          if (row.lastError === 'UNCERTAIN') fail('UNCERTAIN');
          if (row.calls >= MAX_CALLS || row.attempts >= MAX_ATTEMPTS) fail('LIMIT');
          if (row.course && verb === 'start') {
            row.pending = {rid,modelId:randomUUID(),kind:'draw',stage:b.config.stage};
          } else {
            const prompt = verb === 'start' ? rules.questionPrompt(row.plan) : phase === 'opponent' ? rules.opponentPrompt(row.state) : rules.reviewPrompt(row.state);
            if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 24*1024) fail('LIMIT');
            row.calls++; row.attempts++;
            row.pending = {rid,prompt,modelId:randomUUID(),kind:verb === 'start' ? 'deal' : phase};
          }
        }
        return {write:prior ? null : row,value:{pending:row.pending}};
      });
      if (!job.pending) { if (job.error) fail(job.error); return job.result; }
      const p = job.pending;
      async function run() {
        let error, text, draw;
        try {
          if (p.kind === 'draw') {
            draw = await bank.draw(owner,id,p.stage);
            if (draw.plan.stage !== p.stage) throw Error('stage mismatch');
            text = draw.text;
          } else {
            const dispatch = () => model(owner,p.prompt,p.modelId);
            text = await (store.once ? store.once(owner,id,p.modelId,dispatch) : dispatch());
          }
        }
        catch (e) {
          // Storage/transport uncertainty is never a license to buy a second call.
          if (p.kind === 'draw') fail('BANK');
          if (!(e instanceof ExerciseError) || e.code === 'PENDING') fail('PENDING');
          error = e.code;
        }
        const out = await tx(row => {
          if (!row) fail('EXPIRED');
          const r = row.ops[rid];
          if (!r || r.fp !== fingerprint) fail('CONFLICT');
          if (row.pending?.modelId !== p.modelId) return {value:receipt(row,r)};
          let state;
          if (!error) {
            try {
              if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>16384) throw Error();
              const base = draw ? draw.plan : p.kind === 'deal' ? row.plan : row.state;
              state = rulesFor(row.course)[draw ? 'deal' : p.kind](JSON.parse(JSON.stringify(base)),text);
              if (draw) row.answerKey = courseKey.validate(state,draw.answerKey);
            } catch { return finish(row,r,null,draw ? 'KEY' : 'OUTPUT'); }
          }
          return finish(row,r,state,error);
        });
        if (out.error) fail(out.error);
        if (draw?.refill && onLow) {
          try { await onLow(p.stage,owner); } catch { console.warn('POKER_COURSE_REFILL','DEMAND_NOT_RECORDED'); }
        }
        return out.result;
      }
      if (!flights.has(p.modelId)) flights.set(p.modelId,run().finally(() => flights.delete(p.modelId)));
      return await flights.get(p.modelId);
    } catch (e) { if (e instanceof ExerciseError) throw e; fail('PENDING'); }
  };
}
function cloudExercise(db, ai, core) {
  return createExercise({core,store:cloudStore(db),bank:require('./course-bank').createCloudBank(db),
    onLow:stage => require('./course-refill').markCloudLow(db,stage), async model(owner,prompt,requestId) {
    try { return (await ai(db,owner,{kind:'exercise',requestId,prompt})).text; }
    catch (e) { fail(({AI_QUOTA:'QUOTA',AI_OFFLINE:'OFFLINE',AI_OUTPUT:'OUTPUT',AI_UNCERTAIN:'UNCERTAIN',AI_UNAVAILABLE:'UPSTREAM'})[e.code] || 'PENDING'); }
  }});
}
module.exports = {createExercise,cloudExercise,memoryStore,ExerciseError};
