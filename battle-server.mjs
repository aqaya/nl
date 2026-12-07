import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const page = new URL('./poker-range-analyzer.html', import.meta.url);
const instructions = {
  preset: '你是无限注德州扑克教练。根据用户给出的牌桌和规则生成合法的翻前行动线和翻牌，只输出 JSON 对象。',
  decision: '你是无限注德州扑克训练对手。仅根据所给公开行动史、自己的底牌和可选动作决策，只输出包含 action 和 amount 的 JSON 对象。',
};

export function battleServer({ key = process.env.OPENAI_API_KEY, model = process.env.OPENAI_MODEL || 'gpt-6.2-astra', request = fetch } = {}) {
  if (!/^[\w.:-]+$/.test(model)) throw new Error('OPENAI_MODEL 格式无效');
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
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        return res.end(key ? html.replace('<head>', `<head><meta name="battle-openai-model" content="${model}">`) : html);
      }
      if (req.url !== '/api/battle' || req.method !== 'POST') return json(404, { error: '未找到接口' });
      if (req.headers.origin !== `http://${host}` || req.headers['content-type']?.split(';')[0] !== 'application/json') return json(403, { error: '仅接受牌桌页面的请求' });
      if (!key) return json(503, { error: '未配置 OPENAI_API_KEY' });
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
      if (!input || !Object.hasOwn(instructions, input.kind) || typeof input.prompt !== 'string' || !input.prompt.trim()) return json(400, { error: '对战请求无效' });
      const upstream = await request('https://api.openai.com/v1/chat/completions', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: instructions[input.kind] }, { role: 'user', content: input.prompt }], response_format: { type: 'json_object' }, max_completion_tokens: input.kind === 'preset' ? 2000 : 1000 }),
      });
      if (!upstream.ok) return json(502, { error: `OpenAI HTTP ${upstream.status}` });
      const text = (await upstream.json()).choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) return json(502, { error: 'OpenAI 未返回决策文本' });
      return json(200, { text });
    } catch (err) {
      return json(502, { error: err.name === 'TimeoutError' ? 'OpenAI 请求超时' : '对战服务请求失败' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = battleServer();
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => {
    console.log(`AI 牌桌：http://127.0.0.1:${server.address().port} · ${process.env.OPENAI_API_KEY ? 'OpenAI' : '本地策略（未设置 OPENAI_API_KEY）'}`);
  });
}
