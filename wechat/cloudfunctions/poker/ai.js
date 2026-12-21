'use strict';

// Cloud function only (Node 16.13+). Deploy poker_ai_quota and poker_ai_ops with
// client reads/writes denied. No secondary indexes required. Operators may purge
// both collections by expiresAt (Date); retain ops for the full retry window.
// Set a cloud function timeout > the vendor deadline, e.g. 60s. Calls are paid
// by the operator. An uncertain/failed dispatched call still consumes one slot.
const { createHash, randomUUID } = require('node:crypto');
const { dayKey } = require('./account');
const { saveFeedback } = require('./history');

let config;
try { config = require('./ai-config.json'); } catch { /* Invalid configuration disables paid calls only. */ }
const vendors = {
  openai: { key: 'OPENAI_API_KEY', endpoint: 'OPENAI_ENDPOINT', url: 'https://api.openai.com/v1/chat/completions', legacyModels: ['gpt-6.3-astra'] },
  minimax: { key: 'MINIMAX_API_KEY', endpoint: 'MINIMAX_ENDPOINT', url: 'https://api.minimax.cn/anthropic/v1/messages', legacyModels: ['MiniMax-M3.1-Flash', 'MiniMax-M3'] },
  bailian: { key: 'BAILIAN_API_KEY', endpoint: 'BAILIAN_ENDPOINT', url: 'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages', legacyModels: ['qwen3.7-plus', 'qwen3.8-flash'] },
};
const summary = 'rationale 是给玩家复盘的三到五句中文策略摘要，不是内部思考过程。结合位置、有效筹码、行动与尺度，区分已入池与待行动者的合理范围；说明自己底牌的作用、牌面上可能的价值牌或听牌，比较所选行动与一个替代方案的价格或目标。信息不足时说明条件，不指定对手底牌或虚构精确权益。';
const exerciseInstruction = '遵循服务端专项练习任务，只输出所要求的最终结果，不输出内部思考过程。';
const serverTask = kind => kind === 'exercise' || kind === 'range-builder';
const system = {
  'range-builder': '按服务端范围构建任务返回指定 JSON 对象，不输出内部思考过程。',
  exercise: exerciseInstruction,
  decision: '你是无限注德州扑克训练对手。仅根据公开行动史、自己的底牌和合法动作决策。只输出 JSON 对象 {"action":"fold/check/call/bet/raise/allin 之一","amount":数字,"rationale":"摘要"}。bet/raise 填本街目标总额（BB），其他动作填 0。' + summary,
  coach: '你是无限注德州扑克教练。仅根据行动时的公开信息及玩家自己的底牌，公平点评实际动作和尺度，不用后续牌面或结果，不替玩家重新决策。只输出 JSON 对象，comment 是两三句中文点评。' + summary,
  range: '你是德州扑克范围训练助手。按局面和请求的格式给出最终范围（例如 TT+, AJs+, KQo 或按手牌的组合数）。只给最终结果，不输出思考过程。',
  recommend: '你是德州扑克策略训练助手。按请求的格式给出可展示的简短建议或范围，区别公开信息与估计。只给最终结果，不输出思考过程。',
};
const summaryEn = ' Write rationale as a public three-to-five sentence strategy summary in Chinese, not private reasoning. Consider position, stacks, action, ranges, blockers and board texture. Compare the price or goal of your action with one alternative. Do not invent hole cards or exact equity.';
const systemEn = {
  'range-builder': 'Return only the JSON object requested by the server-generated Holdem range exercise. Do not include private reasoning.',
  exercise: 'Follow the server-generated Holdem exercise task and return only the requested final output. Do not include private reasoning.',
  decision: 'You are a no-limit Holdem opponent. Use only public actions, your hole cards and legal moves. Return only JSON with action (fold/check/call/bet/raise/allin), amount (total street wager in BB for bet/raise, otherwise 0), and rationale.' + summaryEn,
  coach: 'You are a no-limit Holdem coach. Review the actual move and sizing using only information available at the time and the player’s own cards, without hindsight. Return only JSON with comment (two or three sentences in Chinese) and rationale.' + summaryEn,
  range: 'You are a Holdem range tutor. Return only the final range in the requested format (e.g. TT+, AJs+, KQo or combo counts). Do not output private reasoning.',
  recommend: 'You are a Holdem strategy tutor. Return only a brief recommendation or range in the requested format. Distinguish public information from estimates. Write explanations in Chinese, without private reasoning.',
};
const messages = {
  AI_INPUT: 'AI 请求参数无效，可使用离线模式。', AI_MODEL: '所选 AI 厂商或模型不可用，可使用离线模式。',
  AI_OFFLINE: '云端 AI 尚未配置，可使用离线模式。', AI_QUOTA: '今日 AI 调用额度已用完，可使用离线模式。',
  AI_PENDING: '此请求已提交，请稍后用原请求编号重试，或使用离线模式。', AI_CONFLICT: '请求编号已用于其他内容，请检查请求。',
  AI_UNAVAILABLE: '云端 AI 暂不可用，可使用离线模式。', AI_TIMEOUT: '云端 AI 响应超时，可使用离线模式。',
  AI_OUTPUT: 'AI 未返回有效结果，可使用离线模式。', AI_UNCERTAIN: '模型响应中断，无法确认结果，请勿重复调用。',
  AI_TOKEN_LIMIT: '模型回复达到长度上限，未能完成。'
};
class PublicError extends Error {
  constructor(code) { super(messages[code]); this.code = code; }
}
function fail(code) { throw new PublicError(code); }
const dayMs = 86400000;
const promptBytes = 24 * 1024, wireBytes = 64 * 1024, textBytes = 8192, deadlineMs = 50000;
const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const { id, seq: isSequence, ownerId } = require('./history-validation');
const summaryKind = kind => kind === 'coach' || kind === 'decision';
function dailyLimit() {
  const v = process.env.POKER_AI_DAILY_LIMIT;
  return /^\d{1,5}$/.test(v || '') && +v <= 10000 ? +v : 0;
}
function modelConfigIssue() {
  const {provider, model} = config || {};
  if (typeof provider !== 'string' || !Object.hasOwn(vendors,provider) || typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)) return 'MODEL_CONFIG_INVALID';
  const vendor = vendors[provider];
  if (!process.env[vendor.key]?.trim()) return 'KEY_MISSING';
  if (process.env[vendor.endpoint] !== undefined && process.env[vendor.endpoint] !== vendor.url) return 'ENDPOINT_MISMATCH';
  if (!dailyLimit()) return 'LIMIT_DISABLED';
  return null;
}
function configuredModel() {
  return modelConfigIssue() ? null : {provider:config.provider, model:config.model};
}
function validate(owner, input) {
  if (!ownerId(owner) || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['kind', 'prompt', 'handId', 'seq', 'requestId'].includes(k)) ||
      typeof input.kind !== 'string' || !Object.hasOwn(system, input.kind) || typeof input.prompt !== 'string' ||
      Buffer.byteLength(input.prompt) > promptBytes || !input.prompt.trim()) fail('AI_INPUT');
  if (summaryKind(input.kind)) {
    if (!id(input.handId) || !id(input.requestId) || !isSequence(input.seq)) fail('AI_INPUT');
  } else if (input.handId !== undefined || input.seq !== undefined || (input.requestId !== undefined && !id(input.requestId))) fail('AI_INPUT');
}

async function readDoc(ref) {
  try {
    const { data } = await ref.get();
    // SDK versions return a null document, an empty array, or a missing-doc error.
    if (Array.isArray(data)) return data[0] || null;
    if (data !== null && (!data || typeof data !== 'object')) fail('AI_UNAVAILABLE');
    return data;
  } catch (e) {
    if (e?.code === 'DATABASE_DOCUMENT_NOT_EXIST' || /document(?: with (?:_id|id) [\w"'-]+)? (?:does not exist|not exists?|not found)\b/i.test(e?.errMsg || e?.message || '')) return null;
    throw e;
  }
}
async function reserve(db, opId, owner, request, selection, now) {
  const fingerprint = hash(request);
  const day = dayKey(now);
  const quotaId = hash([owner, day]).slice(0, 32);
  return db.runTransaction(async tx => {
    const op = tx.collection('poker_ai_ops').doc(opId);
    const previous = await readDoc(op);
    if (previous) {
      if (previous.fingerprint === fingerprint) return previous;
      // Before the shared config, the fingerprint included one of these fixed catalog entries.
      if (Object.entries(vendors).some(([provider,v]) => v.legacyModels.some(model => hash([...request,provider,model]) === previous.fingerprint))) return previous;
      return {state:'conflict'};
    }
    if (!selection) fail('AI_OFFLINE');
    const quota = tx.collection('poker_ai_quota').doc(quotaId);
    const prior = await readDoc(quota);
    const count = prior === null ? 0 : prior.count;
    if (!Number.isSafeInteger(count) || count < 0) fail('AI_UNAVAILABLE');
    if (count >= dailyLimit()) return { state: 'quota' };
    const expiresAt = new Date(now + 7 * dayMs);
    await quota.set({ data: { day, count: count + 1, expiresAt } });
    await op.set({ data: { state: 'pending', fingerprint, expiresAt, ...(serverTask(request[0]) && {reservedAt:now}) } });
    // Never call a vendor or write feedback in a retryable transaction callback.
    return { state: 'dispatch' };
  });
}
function publicText(value, limit = textBytes) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit ||
      /<\/?(?:think(?:ing)?|reasoning|analysis|redacted_thinking)\b/i.test(value)) fail('AI_OUTPUT');
  return value.trim();
}
function parseReply(kind, body, openai) {
  let text;
  if (openai) {
    const choice = body?.choices?.[0];
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal) fail('AI_OUTPUT');
    text = publicText(choice.message?.content);
  } else {
    if (!Array.isArray(body?.content) || body.type === 'error' || (body.stop_reason && body.stop_reason !== 'end_turn' && body.stop_reason !== 'stop_sequence')) fail('AI_OUTPUT');
    text = publicText(body.content.filter(b => b?.type === 'text').map(b => publicText(b.text)).join('\n'));
  }
  if (!summaryKind(kind)) return { text };
  let obj;
  const json = text.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? text;
  try { obj = JSON.parse(json); } catch { fail('AI_OUTPUT'); }
  const rationale = publicText(obj?.rationale, 4096);
  if (kind === 'coach') return { comment: publicText(obj.comment, 2048), rationale };
  const { action, amount = 0 } = obj;
  const sized = action === 'bet' || action === 'raise';
  if (!['fold', 'check', 'call', 'bet', 'raise', 'allin'].includes(action) || !Number.isFinite(amount) || amount < 0 || (sized && amount === 0)) fail('AI_OUTPUT');
  return { action, amount: sized ? amount : 0, rationale };
}
async function postJson(url, {headers, body, signal}) {
  if (typeof fetch === 'function') {
    const res = await fetch(url, {method:'POST', headers, body, signal, redirect:'error'});
    return {status:res.status, length:res.headers.get('content-length'), stream:res.body};
  }
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, {method:'POST', headers, signal}, res => {
      resolve({status:res.statusCode, length:res.headers['content-length'], stream:res});
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function callVendor({ provider, model }, { kind, prompt }) {
  const v = vendors[provider];
  if (modelConfigIssue()) fail('AI_OFFLINE');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deadlineMs);
  try {
    const openai = provider === 'openai', key = process.env[v.key].trim();
    const user = { role: 'user', content: prompt };
    const flash = provider === 'minimax' && model === 'DeepSeek-Flash';
    const budget = flash && (kind === 'decision' || kind === 'range-builder') ? 8096 : summaryKind(kind) ? 1200 : 2048;
    console.info('POKER_AI_REQUEST',kind,provider,model);
    const {status, length, stream} = await postJson(v.url, {
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(openai ? { Authorization: `Bearer ${key}` } : { 'anthropic-version': '2023-06-01', 'x-api-key': key }) },
      body: JSON.stringify({ model, stream: false, ...(openai
        ? { messages: [{ role: 'system', content: systemEn[kind] }, user], max_completion_tokens: budget }
        : { system: system[kind], messages: [user], max_tokens: budget, ...(provider === 'bailian' ? { thinking: { type: 'disabled' } } : {}) }) }),
    });
    if (status < 200 || status >= 300) {
      console.warn('POKER_AI_HTTP',status);
      if (serverTask(kind)) {
        if (status === 408 || status >= 500) fail('AI_UNCERTAIN');
        if (status === 429) fail('AI_QUOTA');
        if (status === 401 || status === 403) fail('AI_OFFLINE');
      }
      fail('AI_UNAVAILABLE');
    }
    if (!stream || Number(length) > wireBytes) fail('AI_OUTPUT');
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      if ((total += chunk.byteLength) > wireBytes) fail('AI_OUTPUT');
      chunks.push(Buffer.from(chunk));
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('AI_OUTPUT'); }
    if (body?.stop_reason === 'max_tokens' || body?.choices?.[0]?.finish_reason === 'length') {
      console.warn('POKER_AI_OUTPUT','TOKEN_LIMIT');
      if (kind === 'range-builder') fail('AI_TOKEN_LIMIT');
    }
    return parseReply(kind, body, openai);
  } catch (e) {
    if (serverTask(kind) && (ctrl.signal.aborted || !(e instanceof PublicError))) fail('AI_UNCERTAIN');
    if (ctrl.signal.aborted) fail('AI_TIMEOUT');
    if (e instanceof PublicError) throw e;
    console.warn('POKER_AI_TRANSPORT','REQUEST_FAILED');
    fail('AI_UNAVAILABLE');
  } finally { clearTimeout(timer); ctrl.abort(); }
}

async function ai(db, owner, input) {
  try {
    validate(owner, input);
    const selection = configuredModel();
    const { kind, prompt, handId, seq, requestId = randomUUID() } = input;
    const opId = hash([owner, requestId.toLowerCase()]).slice(0, 32);
    const op = db.collection('poker_ai_ops').doc(opId);
    let record = await reserve(db, opId, owner, [kind, handId, seq, prompt], selection, Date.now());
    if (record.state === 'dispatch') {
      try { record = { state: 'done', result: await callVendor(selection, input) }; }
      catch (e) { record = { state: 'failed', errorCode: e.code }; }
      // If finalization fails, leave the reservation closed rather than risk a second charge.
      await op.update({ data: record });
    }
    if (record.state === 'conflict') fail('AI_CONFLICT');
    if (record.state === 'quota') fail('AI_QUOTA');
    if (record.state === 'pending') {
      // A worker that disappeared after reservation may already have paid. Never
      // reopen that reservation, but do not ask the player to poll it for hours.
      if (serverTask(kind) && Date.now() - record.reservedAt > deadlineMs + 60000) fail('AI_UNCERTAIN');
      fail('AI_PENDING');
    }
    if (record.state !== 'done' && record.state !== 'failed') fail('AI_UNAVAILABLE');
    if (summaryKind(kind) && !record.feedbackSaved) {
      // Idempotent history write keyed by the same correlation. A retry can repair
      // a failed history write using only the cached public result, without a model call.
      await saveFeedback(db, owner, { kind, handId, seq, requestId, status: record.state === 'done' ? 'ok' : 'unavailable',
        rationale: record.result?.rationale || '', comment: record.result?.comment || '' });
      await op.update({ data: { feedbackSaved: true } });
    }
    if (record.state === 'failed') {
      const error = new PublicError(Object.hasOwn(messages, record.errorCode) ? record.errorCode : 'AI_UNAVAILABLE');
      error.feedbackSaved = summaryKind(kind);
      error.finalized = true; // A persisted vendor outcome, not a failed reservation or cache read.
      throw error;
    }
    return record.result;
  } catch (e) {
    if (e instanceof PublicError && !(serverTask(input?.kind) && e.code === 'AI_UNAVAILABLE' && !e.finalized)) throw e;
    console.warn('POKER_AI_STORAGE','OP_OR_FEEDBACK_FAILED');
    fail(serverTask(input?.kind) ? 'AI_PENDING' : 'AI_UNAVAILABLE');
  }
}
module.exports = { ai, configuredModel, modelConfigIssue, modelTimeoutMs: deadlineMs, PublicError };
