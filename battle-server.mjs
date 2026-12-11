import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { releaseBattlePort } from './battle-port.mjs';
import { createRequire } from 'node:module';
import { createHistoryStore } from './battle-history.mjs';
import { handleHistory, isHistoryId, isSequence } from './battle-history-api.mjs';

const page = new URL('./poker-range-analyzer.html', import.meta.url);
const rangeAssessment = 'rationale 是仅供后台复盘的一段中文策略摘要。用三到五句说明本局最影响选择的因素：结合自己和主要对手的位置、有效筹码、各街行动及尺度，估计双方合理范围，并说明自己的底牌在己方范围中的作用。' +
  '区分已入池与尚待行动的对手；多人底池不要把不同位置的范围混为一谈。翻后结合实际牌面说明哪些价值牌、听牌或诈唬组合仍合理。' +
  '结合跟注价格或下注目标，比较所选行动与一个可行替代的取舍。范围是推测，不指定对手底牌，不虚构精确频率或权益；信息不足时指出会改变结论的条件。';
const decisionReasons = {
  price: '按当前跟注价格继续，无需再加注。',
  decline: '当前价格不值得继续投入，选择弃牌。',
  control: '控制底池大小，避免在这一街投入更多筹码。',
  pressure: '提高对手继续的代价，争取让对手弃牌。',
  build: '主动做大底池，争取从对手的继续范围中获得价值。',
  initiative: '主动下注或加注，不把决定下注尺度的机会留给对手。',
};
const instructions = {
  decision: '你是无限注德州扑克训练对手。仅根据所给公开行动史、自己的底牌和可选动作决策，只输出一个 JSON 对象：action 是可选动作名，amount 是以 BB 为单位的数字（无需下注时可省略），另附 rationale 字符串。' + rangeAssessment + ` 另选一项最符合本次行动的公开策略理由，字段 reasonCode：${Object.entries(decisionReasons).map(([k, v]) => `${k}（${v}）`).join('、')}。`,
  coach: '你是无限注德州扑克教练。只依据玩家行动当时的公开局面、行动史和玩家自己的底牌，公平点评玩家实际提交的动作和尺度，不要替玩家重新决策。合理打法应予肯定；有更好的选择时简述取舍。不得使用对手底牌、后续公共牌、摊牌结果等事后信息。只输出一个 JSON 对象：comment 是展示给玩家的两三句简明中文纯文本点评，另附 rationale 字符串。' + rangeAssessment,
};

function publicReply(kind, reply) {
  if (kind === 'coach') return typeof reply?.comment === 'string' && reply.comment.trim() ? reply.comment : null;
  if (!['fold', 'call', 'check', 'raise', 'bet', 'allin'].includes(reply?.action)) return null;
  const { action, amount } = reply;
  if (amount !== undefined && !Number.isFinite(amount)) return null;
  const summary = typeof reply.reasonCode === 'string' && Object.hasOwn(decisionReasons, reply.reasonCode) ? decisionReasons[reply.reasonCode] : undefined;
  return JSON.stringify({ action, amount, summary });
}

function problem(err) {
  if (err?.code === 'subscription_sharing_usage_limit_exceeded' || err?.status === 429) return [429, 'ChatGPT 套餐用量已达上限或暂时限流', 'rate_limit'];
  if (err?.code === 'subscription_sharing_user_not_eligible') return [403, '当前 ChatGPT 套餐或工作区不支持用量共享', 'ineligible'];
  if (['sign_in_required','invalid_grant','sharing_not_enabled','access_denied'].includes(err?.code) || [401,403].includes(err?.status)) return [403, '请重新登录 ChatGPT 并授权使用套餐', 'authorization'];
  return [502, 'ChatGPT 套餐服务暂不可用，请检查连接后重试', 'upstream_error'];
}

function stdoutLogger(record) {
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
      detail.model = model === 'gpt-6.2-astra' ? model : 'other';
      detail.modelCalled = true;
      emit('model_call', { instructions, prompt: input[0].content });
    },
    modelOutput(output) { emit('model_output', { output }); },
  };
}

export function battleServer({ client, logger = stdoutLogger, history = createHistoryStore() } = {}) {
  let model = '';
  async function connection() {
    model = '';
    const session = await client.getSession();
    if (!session.sharing || session.status !== 'connected') return '尚未授权使用 ChatGPT 套餐';
    const models = (await client.listModels({ signal: AbortSignal.timeout(15000) })).filter(m => /^[\w.:-]+$/.test(m.slug));
    model = models.find(m => m.slug === 'gpt-6.2-astra')?.slug || models.find(m => /astra/i.test(m.slug))?.slug || models[0]?.slug || '';
    return model ? '' : '套餐未提供可用模型';
  }
  const server = createServer(async (req, res) => {
    const port = req.socket.localPort;
    const host = req.headers.host;
    // Recognize rejected query-bearing requests without ever logging their URL.
    const path = req.url.split('?', 1)[0];
    const route = path === '/api/battle' ? 'battle' : path === '/api/battle/login' ? 'login' : null;
    const historyRoute = /^\/api\/history\/(save|list|get|stats|opportunities|notebook-(?:add|remove|list|prompt|reveal)|drill-(?:list|prompt|reveal))$/.exec(path)?.[1];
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
        const html = await readFile(page, 'utf8');
        const state = await connection().catch(err => problem(err)[1]);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        return res.end(html.replace('<head>', `<head><meta name="battle-chatgpt-model" content="${model}"><meta name="battle-chatgpt-status" content="${state}">`));
      }
      if ((!route && !historyRoute) || req.url !== path || req.method !== 'POST') return json(404, { error: '未找到接口' }, 'invalid_route_or_method');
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
        if (length > (historyRoute === 'save' ? 1024 * 1024 : 65536)) return json(413, { error: '请求过长' }, 'body_too_large');
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return json(400, { error: '请求不是有效 JSON' }, 'invalid_json'); }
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
      if (res.destroyed) return;
      const options = { model, input: [{ role: 'user', content: input.prompt }], instructions: instructions[input.kind], signal: AbortSignal.timeout(60000) };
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
      const [code, error, category] = problem(err);
      recordFeedback(category);
      return json(code, { error }, category);
    }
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
