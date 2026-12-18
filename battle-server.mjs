import { createServer } from 'node:http';
import { randomUUID, createHmac, randomBytes } from 'node:crypto';
import rangeBuilderService from './wechat/cloudfunctions/poker/range-builder-service.js';
import exerciseService from './wechat/cloudfunctions/poker/exercise.js';
import {createDesktopRefill, courseBankDir} from './battle-course-refill.mjs';
import courseBank from './wechat/cloudfunctions/poker/course-bank.js';
const {createExercise,memoryStore,ExerciseError} = exerciseService;
import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { releaseBattlePort } from './battle-port.mjs';
import { createRequire } from 'node:module';
import { validBenchmarkRecord } from './battle-benchmark-archive.mjs';
import { miniDefaults, validMiniOptions } from './battle-benchmark-minimax.mjs';
import { createHistoryStore, isHistoryPage } from './battle-history.mjs';
import { handleHistory, isHistoryId, isSequence } from './battle-history-api.mjs';

const page = new URL('./poker-range-analyzer.html', import.meta.url);
const rangeAssessment = 'rationale 是供玩家查看和复盘的一段中文策略摘要。用三到五句说明本局最影响选择的因素：结合自己和主要对手的位置、有效筹码、各街行动及尺度，估计双方合理范围，并说明自己的底牌在己方范围中的作用。' +
  '区分已入池与尚待行动的对手；多人底池不要把不同位置的范围混为一谈。翻后结合实际牌面说明哪些价值牌、听牌或诈唬组合仍合理。' +
  '结合跟注价格或下注目标，比较所选行动与一个可行替代的取舍。范围是推测，不指定对手底牌，不虚构精确频率或权益；信息不足时指出会改变结论的条件。';
const instructions = {
  decision: '你是无限注德州扑克训练对手。仅根据所给公开行动史、自己的底牌和可选动作决策，只输出一个 JSON 对象：action 是可选动作名，amount 是以 BB 为单位的数字（无需下注时可省略），另附 rationale 字符串。' + rangeAssessment,
  coach: '你是无限注德州扑克教练。只依据玩家行动当时的公开局面、行动史和玩家自己的底牌，公平点评玩家实际提交的动作和尺度，不要替玩家重新决策。合理打法应予肯定；有更好的选择时简述取舍。不得使用对手底牌、后续公共牌、摊牌结果等事后信息。只输出一个 JSON 对象：comment 是展示给玩家的两三句简明中文纯文本点评，另附 rationale 字符串。' + rangeAssessment,
};

const rangeAssessmentEn = ' Write rationale as a public strategy summary in Chinese, in three to five sentences. Use positions, effective stacks, action history and sizing to estimate plausible ranges for both sides and explain where your hand fits. Distinguish players already in the pot from those yet to act; do not merge different opponents into a single range in a multiway pot. Postflop, identify plausible value hands, draws or bluffs on this board. Use the call price or bet objective to compare the chosen action with a legal alternative. Ranges are estimates: do not assign opponents exact hole cards or invent precise frequencies or equities. Mention material uncertainties.';
const instructionsEn = {
  decision: 'You are a no-limit Texas Holdem training opponent. Decide using only the supplied public action history, your own hole cards and the available actions. Return exactly one JSON object: action is a legal action name, amount is numeric in BB (optional when no bet is needed), and rationale is a string.' + rangeAssessmentEn,
  coach: 'You are a no-limit Texas Holdem coach. Evaluate the action and sizing the player actually submitted, using only the public state, action history and the player\'s own hole cards at the time. Do not decide for the player. Acknowledge sound play; explain trade-offs if a better option exists. Do not use opponents\' hole cards, future board cards, showdown results or other hindsight. Return exactly one JSON object with comment (two or three concise plain-text sentences in Chinese) and a rationale string.' + rangeAssessmentEn,
};
const DEFAULT_GPT_MODEL = 'gpt-6.3-astra';
function usesEnglishPrompt(model) {
  return /(?:^|[/:])(?:gpt|chatgpt)(?=$|[-._\d])|(?:^|[/:])o[134](?=$|[-._])/i.test(String(model || '').trim());
}
// Kept identical to the standalone HTML transport; the parity test exercises both wires.
const benchmarkPromptEn = 'You are a no-limit Texas Holdem player. Choose a legal action using the supplied game state and your own hole cards. Return only one JSON object with action, amount and rationale. action must be one of fold, check, call, bet, raise or allin. amount must be a finite nonnegative JSON number in BB. For bet/raise use the total wager on this street, between minRaiseTo and maxRaiseTo in 0.1 BB increments. For all other actions include the numeric value 0. Do not quote numbers or append BB. Write rationale as one or two sentences in Chinese summarizing relevant board, position or price factors for later review (at most 1000 characters). No extra fields, private reasoning or Markdown.';
const benchmarkPrompt = '你是无限注德州扑克选手。根据给定的局面、自己的底牌和合法动作选择行动。仅输出一个 JSON 对象，包含 action、amount 和 rationale。action 是 fold、check、call、bet、raise、allin 之一；amount 是非负有限数字，单位 BB，bet/raise 为本街下注总额，必须在 minRaiseTo 与 maxRaiseTo 之间，精确到 0.1 BB；其他动作也必须保留 amount 并填数字 0，不加引号或 BB 后缀。rationale 用一两句中文概括影响该行动的牌面、位置或价格因素，供赛后复盘，最多 1000 字符。不要添加其他字段、思维过程或 Markdown。';
const benchmarkSlug = s => typeof s === 'string' && /^[\w.:-]{1,200}$/.test(s);
const jsonObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Return only fixed diagnostics to the browser, never model text or arbitrary keys.
function benchmarkReply(text, {allowFence = false} = {}) {
  if (typeof text !== 'string') return {error:'没有决策文本'};
  if (text.length > 4096) return {error:'决策文本超过 4096 字符'};
  if (allowFence) {
    const trimmed = text.trim();
    const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    text = fence ? fence[1] : trimmed;
  }
  let reply;
  try { reply = JSON.parse(text); } catch { return {error:'决策文本不是单个有效的 JSON 值'}; }
  if (!jsonObject(reply)) return {error:'决策顶层必须是 JSON 对象，不能是数组、字符串或其他值'};
  const missing = ['action','amount'].filter(k => !Object.hasOwn(reply,k));
  if (missing.length) return {error:`缺少必填字段 ${missing.join('、')}`};
  const { action, amount } = reply;
  if (!['fold','check','call','bet','raise','allin'].includes(action)) return {error:'action 必须是 fold、check、call、bet、raise 或 allin'};
  if (!Number.isFinite(amount) || amount < 0) return {error:'amount 必须是非负的 JSON 数字，不能是字符串或 null'};
  if (['bet','raise'].includes(action) && amount === 0) return {error:'bet 或 raise 的 amount 必须大于 0'};
  if (Object.keys(reply).some(k => !['action','amount','rationale'].includes(k))) return {error:'包含未允许的额外字段，只接受 action、amount 和 rationale'};
  if ('rationale' in reply && typeof reply.rationale !== 'string') return {error:'rationale 必须是字符串'};
  if (reply.rationale?.length > 1000) return {error:'rationale 超过 1000 字符'};
  return {reply};
}

// Extract only documented error fields; never forward the envelope, prompts or headers.
function minimaxErrorDetail(data, key) {
  const vendor = data?.error, base = data?.base_resp;
  const message = [vendor?.message, base?.status_msg, data?.message, vendor].find(s => typeof s === 'string' && s.trim());
  const codes = [vendor?.type, vendor?.code, base?.status_code].filter(v =>
    Number.isSafeInteger(v) || (typeof v === 'string' && /^[\w.:-]{1,64}$/.test(v)));
  const text = [...new Set(codes), message].filter(v => v !== undefined).join(' · ');
  return text.replaceAll(key.trim(), '[已隐藏]').replace(/\bBearer\s+[^\s,;]+|\bsk-[\w.-]+/gi, '[已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);
}
async function readMinimaxJson(response, limit, capture, key) {
  const chunks = [];
  let size = 0, text;
  capture.complete = false;
  try {
    for await (const chunk of response.body) {
      const n = Math.min(limit - size, chunk.byteLength);
      chunks.push(chunk.subarray(0,n)); size += n;
      if (n < chunk.byteLength) throw new RangeError('response_too_large');
    }
    capture.complete = true;
  } finally {
    text = Buffer.concat(chunks).toString();
    capture.body = text.replaceAll(key, '[已隐藏]');
  }
  return JSON.parse(text);
}

const minimaxBenchmarkResponseBytes = 4 * 1024 * 1024;

async function minimaxDecision(input, key, send, signal, json, logCall) {
  if (!key?.trim()) return json(503, { retryable:false, error: '服务器未配置 MINIMAX_API_KEY，请为座位填写 API Key 或配置后重启服务' });
  const { model, observation } = input;
  const options = input.options ?? miniDefaults(model);
  const payload = { model, system: usesEnglishPrompt(model) ? benchmarkPromptEn : benchmarkPrompt, messages: [{ role: 'user', content: JSON.stringify(observation) }],
    ...(options.thinking || options.effort ? {thinking:{type:options.thinking ?? 'adaptive'}} : {}),
    ...(options.effort ? {output_config:{effort:options.effort}} : {}), max_tokens: options.max_tokens, stream: false };
  const url = 'https://api.minimax.cn/anthropic/v1/messages';
  const headers = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': key.trim() };
  const exchange = {request:{method:'POST', url, headers:{...headers, 'x-api-key':'[已隐藏]'}, body:payload}, response:null};
  logCall(payload, exchange);
  const response = await send(url, {method:'POST', redirect:'error', signal, headers, body:JSON.stringify(payload)});
  exchange.response = {status:response.status, headers:Object.fromEntries(Array.from(response.headers, ([name,value]) =>
    [name, /cookie|authorization|api-key|token/i.test(name) ? '[已隐藏]' : value.replaceAll(key.trim(), '[已隐藏]')])), body:'', complete:!response.body};
  const fail = (status, error, envelope, retryable = false) => {
    const upstreamDetail = minimaxErrorDetail(envelope, key);
    return json(status, {error, retryable, ...(upstreamDetail && {upstreamDetail})});
  };
  if (!response.ok) {
    let envelope;
    try { if (response.body) envelope = await readMinimaxJson(response, 16 * 1024, exchange.response, key.trim()); }
    catch { signal.throwIfAborted(); /* Missing, oversized or non-JSON diagnostic: keep the HTTP status. */ }
    if (response.status === 401) return fail(401, 'MiniMax 拒绝了本次使用的 API Key，请检查密钥来源和有效性', envelope);
    return fail([403,429,504].includes(response.status) ? response.status : 502, `MiniMax 上游返回 HTTP ${response.status}`, envelope,
      response.status === 408 || response.status === 429 || response.status >= 500);
  }
  if (!response.body) return json(502, { error: 'MiniMax 上游未返回响应正文' });
  let data;
  try { data = await readMinimaxJson(response, minimaxBenchmarkResponseBytes, exchange.response, key.trim()); }
  catch (err) {
    if (err instanceof RangeError) return json(502, { error: 'MiniMax 响应过长' });
    if (err instanceof SyntaxError) return json(502, { error: 'MiniMax 上游响应不是有效 JSON' });
    throw err;
  }
  const code = data?.base_resp?.status_code;
  if (Number.isSafeInteger(code) && code !== 0) return fail(502, `MiniMax 上游业务错误，错误码 ${code}`, data);
  if (data?.type === 'error' || data?.error) return fail(502, 'MiniMax 上游返回错误而非模型决策', data);
  if (data?.stop_reason === 'max_tokens') return json(502, { error: `MiniMax 输出达到 max_tokens 上限（本次请求 ${payload.max_tokens}），决策未完成` });
  if (data?.stop_reason && !['end_turn','stop_sequence'].includes(data.stop_reason)) return json(502, { error: 'MiniMax 在决策完成前停止了生成' });
  const text = Array.isArray(data?.content) && data.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('');
  if (!text || !text.trim()) return json(502, { error: 'MiniMax 未返回决策文本' });
  const {reply, error} = benchmarkReply(text, {allowFence:true});
  return error ? json(502, {error:`MiniMax 决策格式无效：${error}`}) : json(200, reply);
}

async function handleBenchmark(route, input, client, res, writeJson, mini, logger) {
  let trace, started, exchange;
  function logCall(payload, upstreamExchange) {
    exchange = upstreamExchange;
    started = performance.now();
    trace = {route:'benchmark', requestId:randomUUID(), provider:route === 'minimax' ? 'minimax' : 'chatgpt', model:input.model};
    logger({...trace, timestamp:new Date().toISOString(), event:'model_call', input:payload});
  }
  function logResult(status, value) {
    if (!trace) return;
    const result = status === 200 ? {event:'model_output', output:JSON.stringify(value)} : {event:'model_error', error:value.error};
    logger({...trace, timestamp:new Date().toISOString(), ...result, status, durationMs:Math.round(performance.now()-started), ...(exchange && {exchange})});
    trace = null;
  }
  function json(status, value) { logResult(status, value); return writeJson(status, value); }
  const listing = route === 'models';
  const withOptions = route === 'minimax' && jsonObject(input) && Object.hasOwn(input,'options');
  if (!jsonObject(input) || (listing ? Object.keys(input).length !== 0 :
    Object.keys(input).length !== (withOptions ? 3 : 2) || !benchmarkSlug(input.model) || !jsonObject(input.observation))) return json(400, { error: '评测请求无效' });
  if (withOptions && !validMiniOptions(input.model,input.options)) return json(400,{error:'MiniMax 模型参数无效'});

  const ctrl = new AbortController();
  const closed = () => ctrl.abort();
  const deadline = listing ? 15000 : route === 'minimax' ? 180000 : 60000;
  const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(deadline)]);
  res.once('close', closed);
  if (res.destroyed) closed();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  async function run() {
    signal.throwIfAborted();
    if (route === 'minimax') return minimaxDecision(input, mini.key, mini.send, signal, json, logCall);
    const session = await client.getSession(); // SDK has no signal for this local lookup.
    signal.throwIfAborted();
    if (!session.sharing || session.status !== 'connected') return json(403, { error: '尚未授权使用 ChatGPT 套餐' });
    const catalog = await client.listModels({ signal });
    signal.throwIfAborted();
    const models = [...new Set(catalog.map(m => m?.slug).filter(benchmarkSlug))];
    if (listing) {
      if (JSON.stringify(models).length > 240 * 1024) return json(502, { error: '模型列表过长' });
      return json(200, { models });
    }
    if (!models.includes(input.model)) return json(403, { error: '套餐未授权所选模型' });
    let length = 0;
    const payload = { model:input.model, instructions:usesEnglishPrompt(input.model) ? benchmarkPromptEn : benchmarkPrompt, input:[{ role:'user', content:JSON.stringify(input.observation) }] };
    logCall(payload);
    const { text } = await client.streamResponse({ ...payload, signal,
      onDelta(delta) { if ((length += delta.length) > 4096) ctrl.abort(new RangeError('response_too_large')); },
    });
    signal.throwIfAborted();
    const {reply} = benchmarkReply(text);
    return reply ? json(200, reply) : json(502, { error: 'ChatGPT 决策格式无效' });
  }
  try { await Promise.race([run(), aborted]); }
  catch (err) {
    if (res.destroyed) { logResult(499, {error:'客户端已断开'}); return; }
    if (signal.reason?.name === 'TimeoutError') return json(504, { error: '评测请求超时' });
    if (route === 'minimax') {
      const code = err?.cause?.code ?? err?.code;
      const suffix = ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(code) ? `（${code}）` : '';
      return json(502, { error: `本机牌桌连接 MiniMax 上游失败或响应传输中断${suffix}` });
    }
    if (signal.reason instanceof RangeError) return json(502, { error: 'ChatGPT 决策过长' });
    const [status, error] = problem(err);
    return json(status, { error });
  } finally {
    signal.removeEventListener('abort', onAbort);
    res.off('close', closed);
  }
}

function publicReply(kind, reply) {
  if (kind === 'coach') return typeof reply?.comment === 'string' && reply.comment.trim() ? reply.comment : null;
  if (!['fold', 'call', 'check', 'raise', 'bet', 'allin'].includes(reply?.action)) return null;
  const { action, amount } = reply;
  if (amount !== undefined && !Number.isFinite(amount)) return null;
  return JSON.stringify({ action, amount, rationale: typeof reply.rationale === 'string' ? reply.rationale : undefined });
}

function problem(err) {
  if (err?.code === 'subscription_sharing_usage_limit_exceeded' || err?.status === 429) return [429, 'ChatGPT 套餐用量已达上限或暂时限流', 'rate_limit'];
  if (err?.code === 'subscription_sharing_user_not_eligible') return [403, '当前 ChatGPT 套餐或工作区不支持用量共享', 'ineligible'];
  if (['sign_in_required','invalid_grant','sharing_not_enabled','access_denied'].includes(err?.code) || [401,403].includes(err?.status)) return [403, '请重新登录 ChatGPT 并授权使用套餐', 'authorization'];
  return [502, 'ChatGPT 套餐服务暂不可用，请检查连接后重试', 'upstream_error'];
}

function stdoutLogger(record) {
  if (record.route === 'benchmark') return console.log('[benchmark]', JSON.stringify(record));
  console.log('[battle]', Object.entries(record).map(([key, value]) => `${key}=${['instructions', 'prompt', 'output'].includes(key) ? JSON.stringify(value) : value}`).join(' '));
}

function observe(res, route, logger) {
  const requestId = randomUUID();
  const started = performance.now();
  const detail = { kind: 'unknown', model: 'none', modelCalled: false };
  let ended = false;
  let errorCategory = 'none';
  function emit(event, fields = {}) {
    logger({ timestamp: new Date().toISOString(), requestId, route, event, ...detail, ...fields });
  }
  function end(aborted) {
    if (ended) return;
    ended = true;
    emit('end', {
      outcome: aborted ? 'abort' : res.statusCode >= 400 ? 'error' : 'success',
      status: aborted ? 499 : res.statusCode, durationMs: Math.round(performance.now() - started),
      errorCategory: aborted ? 'client_abort' : errorCategory,
    });
  }
  res.once('finish', () => end(false));
  res.once('close', () => end(true));
  emit('start');
  return {
    setKind(kind) { detail.kind = kind; }, // Caller has checked the instructions allowlist.
    setError(category) { errorCategory = category; },
    modelCall({ model, instructions, input }) {
      detail.model = model === DEFAULT_GPT_MODEL ? model : 'other';
      detail.modelCalled = true;
      emit('model_call', { instructions, prompt: input[0].content });
    },
    modelOutput(output) { emit('model_output', { output }); },
  };
}

export function battleServer({ client, exerciseCore, courseDir = courseBankDir(), arenaGeneration = true, logger = stdoutLogger, history = createHistoryStore(), minimaxFetch = fetch, minimaxApiKey = process.env.MINIMAX_API_KEY, minimaxDeepSeekFlashModel = process.env.MINIMAX_DEEPSEEK_FLASH_MODEL } = {}) {
  const flashId = minimaxDeepSeekFlashModel?.trim();
  const flashMeta = benchmarkSlug(flashId) && flashId !== minimaxApiKey?.trim() && !/^(?:sk-|MiniMax-M)/i.test(flashId)
    ? `<meta name="benchmark-minimax-deepseek-flash-model" content="${flashId}">` : '';
  let model = '';
  async function modelSelection() {
    const session = await client.getSession();
    if (!session.sharing || session.status !== 'connected') return {slug:'',status:'尚未授权使用 ChatGPT 套餐'};
    const models = (await client.listModels({ signal: AbortSignal.timeout(15000) })).filter(m => /^[\w.:-]+$/.test(m.slug));
    const slug = models.find(m => m.slug === DEFAULT_GPT_MODEL)?.slug || models.find(m => /astra/i.test(m.slug))?.slug || models[0]?.slug || '';
    return {slug,status:slug ? '' : '套餐未提供可用模型'};
  }
  async function connection() {
    model = '';
    const selection = await modelSelection();
    model = selection.slug;
    return selection.status;
  }
  // Bind private exercise state to this browser and server lifetime, not to a client-supplied UUID alone.
  const cookieKey = randomBytes(32);
  const sign = value => createHmac('sha256',cookieKey).update(value).digest('hex');
  async function exerciseModel(_owner,prompt,_requestId,checkSession = false) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(),60000);
    let dispatched = false, bytes = 0;
    const elapsed = new Promise((_,reject) => ctrl.signal.addEventListener('abort',() => reject(ctrl.signal.reason),{once:true}));
    try {
      return await Promise.race([elapsed,(async () => {
        const selected = checkSession || !model ? (await modelSelection()).slug : model;
        if (!selected) throw new ExerciseError('OFFLINE');
        ctrl.signal.throwIfAborted();
        dispatched = true;
        const {text} = await client.streamResponse({model:selected,signal:ctrl.signal,
          instructions:'Follow the supplied Holdem exercise task. Return only its requested final output, without private reasoning.',
          input:[{role:'user',content:prompt}], ...(arenaGeneration && {maxOutputTokens:4096}),
          onDelta(delta) { if ((bytes += Buffer.byteLength(delta)) > 16384) ctrl.abort(new ExerciseError('OUTPUT')); }});
        return text;
      })()]);
    } catch (e) {
      if (e instanceof ExerciseError) throw e;
      const [status] = problem(e);
      const refused = Number.isInteger(e?.status) && e.status < 500 && e.status !== 408;
      throw new ExerciseError(status === 403 ? 'OFFLINE' : status === 429 ? 'QUOTA' : !dispatched || refused ? 'UPSTREAM' : 'UNCERTAIN');
    } finally { clearTimeout(timer); }
  }
  const bank = courseBank.createDiskBank({dir:courseDir});
  const refill = createDesktopRefill({dir:courseDir, bank, model:exerciseModel});
  const exercise = createExercise({core:exerciseCore, store:memoryStore(), model:exerciseModel, bank, onLow:refill.markLow});
  const rangeBuilder = rangeBuilderService.desktopRangeBuilder((owner,prompt,id) => exerciseModel(owner,prompt,id,true));
  const server = createServer(async (req, res) => {
    const port = req.socket.localPort;
    const host = req.headers.host;
    // Recognize rejected query-bearing requests without ever logging their URL.
    const path = req.url.split('?', 1)[0];
    const route = path === '/api/battle' ? 'battle' : path === '/api/battle/login' ? 'login' : null;
    const historyRoute = /^\/api\/history\/(round-save|round-list|save|list|get|stats|opportunities|notebook-(?:add|remove|list|prompt|reveal)|drill-(?:list|prompt|reveal))$/.exec(path)?.[1];
    const benchmarkRoute = /^\/api\/benchmark\/(models|decision|minimax|archive|runs|hands|hand)$/.exec(path)?.[1];
    const exerciseRoute = /^\/api\/exercise\/(start|get|act|next)$/.exec(path)?.[1];
    const builderRoute = /^\/api\/range-builder\/(question|review)$/.exec(path)?.[1];
    const cookieName = `pokerExercise${port}`;
    const cookie = req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1);
    const browser = cookie?.split('.')[0];
    const exerciseOwner = /^[a-f0-9]{32}$/.test(browser) && cookie === `${browser}.${sign(browser)}` ? browser : null;
    function issueOwner() {
      const token = randomBytes(16).toString('hex');
      res.setHeader('Set-Cookie',`${cookieName}=${token}.${sign(token)}; HttpOnly; SameSite=Strict; Path=/`);
      return token;
    }
    const trace = route && observe(res, route, logger);
    let feedbackRef;
    function recordFeedback(status, reply) {
      if (!feedbackRef) return;
      const row = { ...feedbackRef, status, rationale: typeof reply?.rationale === 'string' ? reply.rationale : '',
        comment: feedbackRef.kind === 'coach' && typeof reply?.comment === 'string' ? reply.comment : '' };
      void history.saveFeedback(row).catch(() => logger({ event: 'history_feedback_unavailable', handId: row.handId, seq: row.seq }));
    }
    const json = (status, value, category = 'none') => {
      if (res.destroyed) return;
      trace?.setError(category);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(403, { error: '仅允许本机访问' }, 'invalid_host');
    try {
      if (req.method === 'GET' && ['/', '/poker-range-analyzer.html'].includes(req.url)) {
        if (!exerciseOwner) issueOwner();
        const html = await readFile(page, 'utf8');
        const state = await connection().catch(err => problem(err)[1]);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        return res.end(html.replace('<head>', `<head>${flashMeta}<meta name="battle-chatgpt-model" content="${model}"><meta name="battle-chatgpt-status" content="${state}"><meta name="arena-round-archive" content="${Boolean(history?.saveRound)}"><meta name="benchmark-archive" content="${Boolean(history?.saveBenchmarkRecord)}"><meta name="benchmark-minimax-key-configured" content="${Boolean(minimaxApiKey?.trim())}">`));
      }
      if ((benchmarkRoute || exerciseRoute || builderRoute) && !/^(?:127\.|::ffff:127\.|::1$)/.test(req.socket.remoteAddress)) return json(403, { error: '仅允许本机访问' });
      if ((!route && !historyRoute && !benchmarkRoute && !exerciseRoute && !builderRoute) || req.url !== path || req.method !== 'POST') return json(404, { error: '未找到接口' }, 'invalid_route_or_method');
      if (req.headers.origin !== `http://${host}` || req.headers['content-type']?.split(';')[0] !== 'application/json') return json(403, { error: '仅接受牌桌页面的请求' }, 'invalid_origin_or_content_type');
      if (req.url === '/api/battle/login') {
        await client.signIn({ reconsent: true });
        const status = await connection();
        return json(200, { model, status });
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > (historyRoute === 'save' || benchmarkRoute === 'archive' ? 1024 * 1024 : 65536)) return json(413, { error: '请求过长' }, 'body_too_large');
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return json(400, { error: '请求不是有效 JSON' }, 'invalid_json'); }
      if (builderRoute) {
        if (cookie !== undefined && !exerciseOwner) return json(403,{error:'浏览器身份已失效，请重新打开本机牌桌页面。'});
        return json(200,await rangeBuilder(exerciseOwner,builderRoute,input,issueOwner));
      }
      if (exerciseRoute) {
        if (!exerciseOwner) return json(403,{error:'请重新打开本机牌桌页面，在本浏览器开始新题。',retry:'restart'});
        return json(200,await exercise(exerciseOwner,exerciseRoute,input));
      }
      if (benchmarkRoute === 'archive') {
        if (!validBenchmarkRecord(input)) return json(400, { error: '评测记录格式无效' });
        if (!history?.saveBenchmarkRecord) return json(503, { error: '未配置本地 MySQL' });
        try { await history.saveBenchmarkRecord(input); }
        catch { return json(503, { error: '本地 MySQL 暂不可用' }); }
        return json(200, { saved: true });
      }
      if (['runs','hands','hand'].includes(benchmarkRoute)) {
        const listRuns = benchmarkRoute === 'runs', detail = benchmarkRoute === 'hand';
        if (!jsonObject(input) || Object.keys(input).length !== (listRuns ? 1 : 2) || (!listRuns && !isHistoryId(input.runId)) ||
            (detail ? !Number.isInteger(input.seq) || input.seq < 1 || input.seq > 6000 : !isHistoryPage(input.page))) return json(400, {error:'评测查询条件无效'});
        if (!history?.listBenchmarkRuns) return json(503, {error:'未配置本地 MySQL'});
        try {
          const result = listRuns ? await history.listBenchmarkRuns(input.page) : detail ? await history.getBenchmarkHand(input.runId,input.seq) : await history.listBenchmarkHands(input.runId,input.page);
          return result ? json(200,result) : json(404,{error:'未找到该手评测记录'});
        } catch { return json(503,{error:'无法读取本地 MySQL 评测归档'}); }
      }
      if (benchmarkRoute) return await handleBenchmark(benchmarkRoute, input, client, res, json,
        { key: req.headers['x-api-key'] || minimaxApiKey, send: minimaxFetch }, logger);
      if (historyRoute) return await handleHistory(historyRoute, input, history, json);
      if (!input || typeof input.kind !== 'string' || !Object.hasOwn(instructions, input.kind)) return json(400, { error: '对战请求无效' }, 'invalid_kind');
      trace.setKind(input.kind);
      if (typeof input.prompt !== 'string' || !input.prompt.trim()) return json(400, { error: '对战请求无效' }, 'invalid_prompt');
      if ([input.handId, input.seq, input.requestId].some(v => v !== undefined)) {
        if (!isHistoryId(input.handId) || !isSequence(input.seq) || !isHistoryId(input.requestId)) return json(400, { error: '行动编号无效' }, 'invalid_history_ref');
        if (history) feedbackRef = { kind: input.kind, handId: input.handId, seq: input.seq, requestId: input.requestId };
      }
      if (!model) {
        const status = await connection();
        if (status) {
          recordFeedback('unavailable');
          return json(403, { error: status }, 'connection_unavailable');
        }
      }
      const settings = input.settings;
      if (settings !== undefined && (!jsonObject(settings) || Object.keys(settings).some(k => !['model','effort','maxOutputTokens'].includes(k)) ||
        ('model' in settings && !benchmarkSlug(settings.model)) || ('effort' in settings && !['low','medium','high','xhigh'].includes(settings.effort)) ||
        ('maxOutputTokens' in settings && !(Number.isInteger(settings.maxOutputTokens) && settings.maxOutputTokens >= 16 && settings.maxOutputTokens <= 131072)))) {
        return json(400, {error:'模型参数无效'}, 'invalid_settings');
      }
      if (!arenaGeneration && (settings?.effort || settings?.maxOutputTokens)) return json(503, {error:'请运行 node setup-arena-parameters.mjs 并重启牌桌，以启用模型参数'}, 'runtime_outdated');
      let selected = model;
      if (settings?.model) {
        const session = await client.getSession();
        if (!session.sharing || session.status !== 'connected' || !(await client.listModels({signal:AbortSignal.timeout(15000)})).some(m => m.slug === settings.model)) {
          return json(403, {error:'套餐未授权所选模型'}, 'connection_unavailable');
        }
        selected = settings.model;
      }
      if (res.destroyed) return;
      const options = { ...settings, model: selected, input: [{ role: 'user', content: input.prompt }], instructions: (usesEnglishPrompt(selected) ? instructionsEn : instructions)[input.kind], signal: AbortSignal.timeout(60000) };
      trace.modelCall(options);
      const { text } = await client.streamResponse(options);
      if (typeof text === 'string') trace.modelOutput(text);
      if (typeof text !== 'string' || !text.trim()) {
        recordFeedback('empty_response');
        return json(502, { error: 'ChatGPT 未返回决策文本' }, 'empty_response');
      }
      let reply;
      try { reply = JSON.parse(text); } catch { /* Invalid replies must not be returned to the table. */ }
      const publicText = publicReply(input.kind, reply);
      if (!publicText) {
        recordFeedback('invalid_response');
        return json(502, { error: 'ChatGPT 回复格式无效' }, 'invalid_response');
      }
      recordFeedback('ok', reply);
      return json(200, { text: publicText });
    } catch (err) {
      if (err instanceof ExerciseError) return json(err.status,{error:err.message,code:err.code,retry:err.retry});
      const [code, error, category] = problem(err);
      recordFeedback(category);
      return json(code, { error }, category);
    }
  });
  server.on('listening', () => {
    const timer = setInterval(() => {
      void refill.runOne().catch(() => console.warn('POKER_COURSE_REFILL_STORAGE'));
    }, 60000);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  });
  if (history) server.once('close', () => { void history.close().catch(() => {}); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const electron = createRequire(import.meta.url)('./chatgpt-devkit/node_modules/electron');
    const entry = fileURLToPath(new URL('./battle-chatgpt.mjs', import.meta.url));
    await releaseBattlePort(Number(process.env.PORT || 8787), electron, entry);
    const child = spawn(electron, [entry], { stdio: 'inherit' });
    child.on('exit', code => { process.exitCode = code ?? 1; });
    child.on('error', err => { console.error(err.message); process.exitCode = 1; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal));
  } catch (err) {
    console.error(err.code === 'MODULE_NOT_FOUND' ? '请先在项目目录运行 bash setup-chatgpt.sh 安装官方 ChatGPT 本地运行时。' : `无法启动本机牌桌：${err.message}`);
    process.exitCode = 1;
  }
}
