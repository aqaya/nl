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
const outputReasons = {
  TOKEN_LIMIT:'模型回复达到长度上限，结果被截断',
  RESPONSE:'模型服务没有返回有效的最终文本',
  JSON:'模型回复不是完整的 JSON',
  FIELDS:'模型返回的字段不符合要求',
  CHOICE:'模型未选中有效的候选行动线',
  BOARD:'模型返回的公共牌数量、格式或去重校验未通过',
  TEXT:'模型返回的训练重点或点评为空、过长或含不允许的字符'
};
function invalidOutput(reason) {
  const e = new ExerciseError('OUTPUT');
  e.message = `${outputReasons[reason]}（${reason}）。原作答已保留。`;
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
  // Only the server needs the full seed. Short choices cannot change the legal line.
  const options = candidates.map(({seed,...node},i) => ({choice:i+1,...node}));
  const example = {choice:1,...(n && {board:['As','Kd','7c','6h','2s'].slice(0,n)}),focus:'一句中文训练重点'};
  const boardRule = n ? `设计恰好 ${n} 张不同的公共牌，每张为点数 2-9TJQKA 加花色 shdc。` : '翻前不发公共牌，不输出 board。';
  const prompt = `从候选行动线中选一道范围构建题，choice 只填候选编号（1 到 ${options.length}）。line 顺序为[街,位置,行动,本街总投入BB,行动后底池BB]。${boardRule}focus 用一句简短中文提示关注位置、尺度或牌面，不给答案，不透露暗牌。只输出一个 JSON 对象，不加解释或额外字段。格式示例：${JSON.stringify(example)}\n` + JSON.stringify({config,candidates:options});
  return {prompt,finish(v) {
    if (!plain(v)) invalidOutput('FIELDS');
    if (candidates.length === 1 && !Object.hasOwn(v,'choice')) v = {...v,choice:1};
    if (!n && v.board == null) v = {...v,board:[]};
    if (!safeKeys(v,['choice','board','focus'])) invalidOutput('FIELDS');
    if (!boardOK(v.board,n)) invalidOutput('BOARD');
    const index = options.findIndex(c => c.choice === v.choice || String(c.choice) === v.choice);
    if (index < 0) invalidOutput('CHOICE');
    const scene = makeScene(config,candidates[index].seed,v.board);
    return {seed:scene.seed,board:scene.board,focus:publicString(v.focus,240)};
  }};
}
function review(config,b) {
  const allocation = b.allocation;
  // Bound shape before iterating. Do not serialize arbitrary nested client fields
  // (or pass them to rules/model), including plausible-looking aggregate totals.
  const keys = Object.keys(allocation);
  if (keys.length > 169) fail('INPUT');
  for (const key of keys) {
    const parts = allocation[key];
    if (!/^[2-9TJQKA]{2}[so]?$/.test(key) || !Array.isArray(parts) || !parts.length || parts.length > 2) fail('INPUT');
    for (const p of parts) {
      if (!plain(p) || !safeKeys(p,Object.hasOwn(p,'to') ? ['action','to','count'] : ['action','count']) ||
          typeof p.action !== 'string' || p.action.length > 16 || !Number.isInteger(p.count) ||
          (Object.hasOwn(p,'to') && !Number.isFinite(p.to))) fail('INPUT');
    }
  }
  if (Buffer.byteLength(JSON.stringify(b)) > 65536) tooLarge();
  const scene = makeScene(config,b.seed,b.board), rows = buildRange(scene);
  let stats;
  try { stats = summarize(scene,rows,allocation); } catch { fail('INPUT'); }
  if (!stats.complete) fail('INPUT');
  // 相同的动作、组合数和尺度只发送一次。
  const policies = [], policyIds = new Map(), hands = [];
  for (const {key,entry,weight,legal} of rows) {
    if (!entry && !weight) continue;
    let policy = null;
    if (weight) {
      const mix = allocation[key].map(p => p.to === undefined ? [p.action,p.count] : [p.action,p.count,p.to]);
      const text = JSON.stringify(mix);
      if (!policyIds.has(text)) { policyIds.set(text,policies.length); policies.push(mix); }
      policy = policyIds.get(text);
    }
    hands.push([key,legal,entry,weight,policy]);
  }
  const distribution = list => list.map(x => [x.action,x.to ?? null,x.weight]);
  const data = {config,seed:b.seed,board:scene.board,pot:scene.pot,toCall:scene.toCall,responseBet:scene.responseBet,
    players:scene.players.map(p=>[p.pos,p.stack,p.paid,p.folded]),line:history(scene),actions:scene.actions,
    total:stats.total,byAction:distribution(stats.byAction),checkWeight:stats.checkWeight,conditional:distribution(stats.conditional),policies,hands};
  const prompt = '点评这份完整的范围构建作答。BB 单位；players=[位置,后手,本街投入,已弃牌]；line=[街,位置,动作,本街总投入,动作后底池]。hands=[手牌,未阻挡组合数,街初组合数,节点组合数,策略下标（0起）]；policies 每项为该牌全部[动作,组合数,可选目标总额]。byAction/conditional=[动作,目标或null,组合数]；过牌后面对 responseBet 的应对组合共 checkWeight 组，不重复累计。请按整数组合数点评，不使用频率或百分比。教学范围不是求解器解。仅用已见行动与牌面，结合具体手牌的实际分配、尺度、价值/诈唬与阻挡给出可执行的中文调整建议。不指定对手暗牌、不编造精确 GTO 频率或 EV。只输出 JSON {"comment":"简短点评"}。\n' + JSON.stringify(data);
  if (Buffer.byteLength(prompt) > 24 * 1024) tooLarge(); // never truncate individual hands
  return {prompt,finish(v) {
    if (!safeKeys(v,['comment'])) invalidOutput('FIELDS');
    return {comment:publicString(v.comment,1500)};
  }};
}
function publicString(v,max) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v)) invalidOutput('TEXT');
  return v.trim();
}
function createRangeBuilder(model,once = (_owner,_prompt,_id,run) => run()) {
  return async (owner,verb,b) => {
    const config = validate(owner,verb,b), rid = b.requestId.toLowerCase();
    const task = verb === 'question' ? question(config,owner,rid) : review(config,b);
    return once(owner,task.prompt,rid,async () => {
      const text = await model(owner,task.prompt,rid);
      if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) invalidOutput('RESPONSE');
      let obj;
      const json = text.trim().match(/^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i)?.[1] ?? text;
      try { obj = JSON.parse(json); } catch { invalidOutput('JSON'); }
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
      if (e instanceof ExerciseError) throw e;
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
    catch (e) {
      if (e?.code === 'AI_TOKEN_LIMIT') invalidOutput('TOKEN_LIMIT');
      if (e?.code === 'AI_OUTPUT') invalidOutput('RESPONSE');
      fail(({AI_CONFLICT:'CONFLICT',AI_QUOTA:'QUOTA',AI_OFFLINE:'OFFLINE',AI_UNAVAILABLE:'UPSTREAM',AI_UNCERTAIN:'UNCERTAIN'})[e?.code] || 'PENDING');
    }
  });
}
module.exports = {desktopRangeBuilder,cloudRangeBuilder};
