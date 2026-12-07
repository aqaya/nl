import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const page = new URL('./poker-range-analyzer.html', import.meta.url);
const instructions = {
  preset: '生成无限注德州扑克翻前场景：为用户和唯一进入翻牌的对手选择确切底牌，并生成合法行动线。只输出包含 heroCards、villainCards 和 actions 的 JSON 对象，不生成公共牌。',
  decision: '你是无限注德州扑克训练对手。仅根据所给公开行动史、自己的底牌和可选动作决策，只输出包含 action 和 amount 的 JSON 对象。',
};

function problem(err) {
  if (err.code === 'subscription_sharing_usage_limit_exceeded' || err.status === 429) return [429, 'ChatGPT 套餐用量已达上限或暂时限流'];
  if (err.code === 'subscription_sharing_user_not_eligible') return [403, '当前 ChatGPT 套餐或工作区不支持用量共享'];
  if (['sign_in_required','invalid_grant','sharing_not_enabled','access_denied'].includes(err.code) || [401,403].includes(err.status)) return [403, '请重新登录 ChatGPT 并授权使用套餐'];
  return [502, 'ChatGPT 套餐服务暂不可用，请检查连接后重试'];
}

export function battleServer({ client } = {}) {
  let model = '';
  async function connection() {
    model = '';
    const session = await client.getSession();
    if (!session.sharing || session.status !== 'connected') return '尚未授权使用 ChatGPT 套餐';
    const models = (await client.listModels({ signal: AbortSignal.timeout(15000) })).filter(m => /^[\w.:-]+$/.test(m.slug));
    model = models.find(m => m.slug === 'gpt-6.2-astra')?.slug || models.find(m => /astra/i.test(m.slug))?.slug || models[0]?.slug || '';
    return model ? '' : '套餐未提供可用模型';
  }
  return createServer(async (req, res) => {
    const port = req.socket.localPort;
    const host = req.headers.host;
    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(403, { error: '仅允许本机访问' });
    try {
      if (req.method === 'GET' && ['/', '/poker-range-analyzer.html'].includes(req.url)) {
        const html = await readFile(page, 'utf8');
        const state = await connection().catch(err => problem(err)[1]);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        return res.end(html.replace('<head>', `<head><meta name="battle-chatgpt-model" content="${model}"><meta name="battle-chatgpt-status" content="${state}">`));
      }
      if (!['/api/battle','/api/battle/login'].includes(req.url) || req.method !== 'POST') return json(404, { error: '未找到接口' });
      if (req.headers.origin !== `http://${host}` || req.headers['content-type']?.split(';')[0] !== 'application/json') return json(403, { error: '仅接受牌桌页面的请求' });
      if (req.url === '/api/battle/login') {
        await client.signIn({ reconsent: true });
        const status = await connection();
        return json(200, { model, status });
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 65536) return json(413, { error: '请求过长' });
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return json(400, { error: '请求不是有效 JSON' }); }
      if (!input || typeof input.kind !== 'string' || !Object.hasOwn(instructions, input.kind) || typeof input.prompt !== 'string' || !input.prompt.trim()) return json(400, { error: '对战请求无效' });
      if (!model) {
        const status = await connection();
        if (status) return json(403, { error: status });
      }
      const { text } = await client.streamResponse({ model, input: [{ role: 'user', content: input.prompt }], instructions: instructions[input.kind], signal: AbortSignal.timeout(60000) });
      if (typeof text !== 'string' || !text.trim()) return json(502, { error: 'ChatGPT 未返回决策文本' });
      return json(200, { text });
    } catch (err) {
      const [code, error] = problem(err);
      return json(code, { error });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const electron = createRequire(import.meta.url)('./chatgpt-devkit/node_modules/electron');
    const child = spawn(electron, [fileURLToPath(new URL('./battle-chatgpt.mjs', import.meta.url))], { stdio: 'inherit' });
    child.on('exit', code => { process.exitCode = code ?? 1; });
    child.on('error', err => { console.error(err.message); process.exitCode = 1; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal));
  } catch {
    console.error('请先在项目目录运行 bash setup-chatgpt.sh 安装官方 ChatGPT 本地运行时。');
    process.exitCode = 1;
  }
}
