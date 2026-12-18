'use strict';

const {createHash} = require('node:crypto');
const {ExerciseError} = require('./exercise');
const {exact, id, ownerId} = require('./history-validation');
const {positions, scenarios, makeScene} = require('./lib/range-builder-scene');
const {buildRange, summarize} = require('./lib/range-builder-strategy');

const sizes = {preflop:0, flop:3, turn:4, river:5};
const fields = ['seats','depth','street','hero','kind'];
const hash = value => createHash('sha256').update(value).digest();
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype,null].includes(Object.getPrototypeOf(v));
const safeKeys = (v,keys) => plain(v) && exact(v,keys);
const errors = {
  INPUT:'范围构建请求无效，请检查条件、牌面或完整分配。', CONFIG:'该位置无法形成所选行动线，请修改条件。',
  OUTPUT:'模型未返回合规的题目或点评；未更改作答，可显式重新请求。',
  CONFLICT:'此请求编号已用于另一题或另一份分配，请使用新编号。',
  UNCERTAIN:'模型请求可能已计费但结果无法确认，请勿自动重新调用。',
  PENDING:'请求尚未确认，请稍后用原编号和原参数重试。',
  CAPACITY:'本机近期范围构建请求已达上限，请稍后再试。',
};
function fail(code) {
  const e = new ExerciseError(code);
  if (errors[code]) e.message = errors[code];
  if (code === 'CONFLICT') e.retry = 'change';
  throw e;
}
function tooLarge() {
  const e = new ExerciseError('INPUT');
  e.status = 413; e.message = '作答数据过长；请合并相近的尺度后重试。本次未调用模型。';
  throw e;
}
function boardOK(v,n) {
  return Array.isArray(v) && v.length === n && new Set(v).size === n &&
    Array.from(v).every(c => typeof c === 'string' && /^[2-9TJQKA][shdc]$/.test(c));
}
function validate(owner,verb,b) {
  if (!ownerId(owner) || !['question','review'].includes(verb) || !safeKeys(b,verb === 'question' ? ['config','requestId'] : ['config','requestId','seed','board','allocation']) ||
      !id(b.requestId) || !safeKeys(b.config,fields)) fail('INPUT');
  const c = b.config;
  if (![6,9].includes(c.seats) || ![100,150,200,300].includes(c.depth) || typeof c.street !== 'string' || !Object.hasOwn(sizes,c.street) ||
      !positions(c.seats).includes(c.hero) || !(c.street === 'preflop' ? ['rfi','3bet','4bet','5bet'] : ['limp','srp','3bet','4bet']).includes(c.kind)) fail('INPUT');
  if (!scenarios(c).includes(c.kind)) fail('CONFIG');
  if (verb === 'review' && (!Number.isInteger(b.seed) || b.seed < 0 || b.seed > 2147483647 || !boardOK(b.board,sizes[c.street]) || !plain(b.allocation))) fail('INPUT');
  // Normalize config key order so CloudBase replay compares the same prompt bytes.
  return Object.fromEntries(fields.map(k => [k,c[k]]));
}
const history = scene => scene.line.map(e => [e.street,e.pos,e.action,e.to,e.pot]);
function question(config,owner,rid) {
  // No ephemeral randomness: a retry on a different cloud worker must reserve
  // exactly the same vendor operation. Do not put the owner's identity in prompts.
  const start = hash(JSON.stringify(['rb1',owner,rid])).readUInt32BE();
  const candidates = [], seen = new Set();
  for (let i = 0; i < 20 && candidates.length < 4; i++) {
    const seed = (start + i) & 0x7fffffff, scene = makeScene(config,seed);
    const node = {line:history(scene),pot:scene.pot,toCall:scene.toCall,responseBet:scene.responseBet};
    const key = JSON.stringify(node);
    if (!seen.has(key)) { seen.add(key); candidates.push({seed,...node}); }
    if (config.kind === 'rfi') break; // Everyone before Hero must fold. No fictitious alternatives.
  }
  const n = sizes[config.street];
  const prompt = `在给定条件下出一道范围构建题。选择最适合训练的真实候选行动线（按 seed 原样选择，不修改动作）。line 顺序为[街,位置,行动,本街总投入BB,行动后底池BB]。根据所选路线设计恰好 ${n} 张不同的当前可见公共牌（点数 2-9TJQKA、花色 shdc；翻前为空），以及与位置、尺度或牌面相关的中文训练重点，不给答案、不透露暗牌。只输出 JSON {"seed":整数,"board":[牌],"focus":"一句训练重点"}。\n` + JSON.stringify({config,candidates});
  return {prompt,finish(v) {
    if (!safeKeys(v,['seed','board','focus']) || !candidates.some(c => v.seed === c.seed) || !boardOK(v.board,n)) fail('OUTPUT');
    const scene = makeScene(config,v.seed,v.board);
    return {seed:scene.seed,board:scene.board,focus:publicString(v.focus,240)};
  }};
}
const rounded = n => Number(n.toPrecision(5));
function review(config,b) {
  const allocation = b.allocation;
  // Bound shape before iterating. Do not serialize arbitrary nested client fields
  // (or pass them to rules/model), including plausible-looking aggregate totals.
  const keys = Object.keys(allocation);
  if (keys.length > 169) fail('INPUT');
  for (const key of keys) {
    const parts = allocation[key];
    if (!/^[2-9TJQKA]{2}[so]?$/.test(key) || !Array.isArray(parts) || !parts.length || parts.length > 128) fail('INPUT');
    for (const p of parts) {
      if (!plain(p) || !safeKeys(p,Object.hasOwn(p,'to') ? ['action','to','pct'] : ['action','pct']) ||
          typeof p.action !== 'string' || p.action.length > 16 || !Number.isFinite(p.pct) ||
          (Object.hasOwn(p,'to') && !Number.isFinite(p.to))) fail('INPUT');
    }
  }
  if (Buffer.byteLength(JSON.stringify(b)) > 65536) tooLarge();
  const scene = makeScene(config,b.seed,b.board), rows = buildRange(scene);
  let stats;
  try { stats = summarize(scene,rows,allocation); } catch { fail('INPUT'); }
  if (!stats.complete) fail('INPUT');
  // Send every eligible hand and its unrounded answer, including mixed sizes.
  // Repeated mixes share one dictionary entry (common for batch assignments).
  const policies = [], policyIds = new Map(), hands = [];
  for (const {key,entry,weight,legal} of rows) {
    if (!entry && !weight) continue;
    let policy = null;
    if (weight) {
      const mix = allocation[key].map(p => p.to === undefined ? [p.action,p.pct] : [p.action,p.pct,p.to]);
      const text = JSON.stringify(mix);
      if (!policyIds.has(text)) { policyIds.set(text,policies.length); policies.push(mix); }
      policy = policyIds.get(text);
    }
    hands.push([key,legal,rounded(entry),rounded(weight),policy]);
  }
  const distribution = list => list.map(x => [x.action,x.to ?? null,rounded(x.weight),rounded(x.pct)]);
  const data = {config,seed:b.seed,board:scene.board,pot:scene.pot,toCall:scene.toCall,responseBet:scene.responseBet,
    players:scene.players.map(p=>[p.pos,p.stack,p.paid,p.folded]),line:history(scene),actions:scene.actions,
    total:rounded(stats.total),byAction:distribution(stats.byAction),checkWeight:rounded(stats.checkWeight),conditional:distribution(stats.conditional),policies,hands};
  const prompt = '点评这份完整的范围构建作答。BB 单位；players=[位置,后手,本街投入,已弃牌]；line=[街,位置,动作,本街总投入,动作后底池]。hands=[手牌,未阻挡组合数,街初加权组合数,节点加权组合数,策略下标（0起）]；policies 每项为该牌全部[动作,百分比,可选目标总额]。byAction/conditional=[动作,目标或null,组合权重,百分比]；过牌后面对 responseBet 的条件分布以 checkWeight 为分母，不重复累计。教学范围不是求解器解。仅用已见行动与牌面，结合具体手牌的实际分配、尺度、价值/诈唬与阻挡给出可执行的中文调整建议。不指定对手暗牌、不编造精确 GTO 频率或 EV。只输出 JSON {"comment":"简短点评"}。\n' + JSON.stringify(data);
  if (Buffer.byteLength(prompt) > 24 * 1024) tooLarge(); // never truncate individual hands
  return {prompt,finish(v) {
    if (!safeKeys(v,['comment'])) fail('OUTPUT');
    return {comment:publicString(v.comment,1500)};
  }};
}
function publicString(v,max) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v)) fail('OUTPUT');
  return v.trim();
}
function createRangeBuilder(model,once = (_owner,_prompt,_id,run) => run()) {
  return async (owner,verb,b) => {
    const config = validate(owner,verb,b), rid = b.requestId.toLowerCase();
    const task = verb === 'question' ? question(config,owner,rid) : review(config,b);
    return once(owner,task.prompt,rid,async () => {
      const text = await model(owner,task.prompt,rid);
      if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) fail('OUTPUT');
      let obj;
      try { obj = JSON.parse(text); } catch { fail('OUTPUT'); }
      return task.finish(obj);
    });
  };
}
function desktopRangeBuilder(model) {
  const ops = new Map(), ttl = 2 * 3600000;
  const execute = createRangeBuilder(model,(owner,prompt,id,run) => {
    const now = Date.now(), key = owner+'|'+id, fp = hash(prompt).toString('hex');
    let count = 0;
    for (const [k,op] of ops) {
      if (op.until <= now) ops.delete(k);
      else if (op.owner === owner) count++;
    }
    const previous = ops.get(key);
    if (previous) { if (previous.fp !== fp) fail('CONFLICT'); return previous.result; }
    if (ops.size >= 128 || count >= 32) fail('CAPACITY');
    const result = Promise.resolve().then(run).catch(e => {
      if (e instanceof ExerciseError) fail(e.code);
      fail('UNCERTAIN');
    });
    ops.set(key,{owner,id,fp,result,until:now+ttl});
    return result;
  });
  return async (owner,verb,b,issueOwner) => {
    if (!owner && issueOwner) {
      // The first POST can also establish the cookie. If its response was lost,
      // don't buy again as a new identity or disclose the original owner's answer.
      const rid = id(b?.requestId) && b.requestId.toLowerCase(), now = Date.now();
      for (const op of ops.values()) if (op.until > now && op.id === rid) fail('UNCERTAIN');
      owner = issueOwner();
    }
    return execute(owner,verb,b);
  };
}
function cloudRangeBuilder(db,ai) {
  return createRangeBuilder(async (owner,prompt,requestId) => {
    try { return (await ai(db,owner,{kind:'range-builder',requestId,prompt})).text; }
    catch (e) { fail(({AI_CONFLICT:'CONFLICT',AI_QUOTA:'QUOTA',AI_OFFLINE:'OFFLINE',AI_OUTPUT:'OUTPUT',AI_UNAVAILABLE:'UPSTREAM',AI_UNCERTAIN:'UNCERTAIN'})[e?.code] || 'PENDING'); }
  });
}
module.exports = {desktopRangeBuilder,cloudRangeBuilder};
