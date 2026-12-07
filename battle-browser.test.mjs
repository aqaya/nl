import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

const port = process.env.CHROME_DEBUG_PORT;
test('对战牌面和每一步决策来源', { skip: !port && '设置 CHROME_DEBUG_PORT 连接本机测试 Chrome', timeout: 30000 }, async t => {
  const chrome = `http://127.0.0.1:${port}`;
  const page = await (await fetch(`${chrome}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open');
  t.after(async () => { ws.close(); await fetch(`${chrome}/json/close/${page.id}`); });
  let seq = 0;
  const pending = new Map();
  let loaded;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Page.loadEventFired') loaded?.();
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const command = async (method, params = {}) => {
    const id = ++seq;
    const reply = new Promise(resolve => pending.set(id, resolve));
    ws.send(JSON.stringify({ id, method, params }));
    const msg = await reply;
    if (msg.error) throw Error(msg.error.message);
    return msg.result;
  };
  const evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception.description);
    return result.result.value;
  };
  await command('Page.enable');
  for (const [mode, source] of [['model', 'ChatGPT 模型决策'], ['error', '本地策略（ChatGPT 回退）'], ['offline', '本地策略（离线）']]) {
    let calls = 0, sharing = mode === 'error';
    const server = battleServer({ client: {
      getSession: async () => ({ status: sharing ? 'connected' : 'disconnected', sharing }),
      signIn: async () => { sharing = true; },
      listModels: async () => [{ slug: 'test-model' }],
      streamResponse: async () => {
        calls++;
        if (mode === 'error') throw Object.assign(Error(), { status: 429 });
        return { text: '{"action":"call"}' };
      },
    } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const ready = new Promise(resolve => { loaded = resolve; });
      await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
      await ready;
      const before = await evaluate(`autoBattleBtn.click(); abEngine.textContent`);
      assert.match(before, /尚无对手决策/);
      if (mode === 'model') {
        assert.match(before, /尚未授权/);
        await evaluate(`new Promise(resolve => {
          const o = new MutationObserver(() => { if (abLogin.hidden) { o.disconnect(); resolve(); } });
          o.observe(abLogin, { attributes:true }); abLogin.click();
        })`);
        assert.match(await evaluate('abEngine.textContent'), /ChatGPT 套餐 · test-model/);
        const deals = await evaluate(`(() => {
          abMode.value = 'preset'; abUserPos.value = 'sb';
          const deals = [];
          for (let i = 0; i < 12; i++) {
            abStartBtn.click();
            const holes = autoBattle.seats.flatMap(s => s.holeCards);
            deals.push([autoBattle.board.slice(), [...holes, ...autoBattle.board, ...autoBattle.deck]]);
            abStopAutoBattle();
          }
          return deals;
        })()`);
        for (const [flop, cards] of deals) {
          assert.equal(flop.length, 3);
          assert.equal(cards.length, 51);
          assert.equal(new Set(cards).size, 51);
        }
        assert.ok(new Set(deals.map(([flop]) => flop.slice().sort().join(' '))).size > 1);
        assert.equal(calls, 0);
      }
      const [banner, log] = await evaluate(`(async () => {
        abMode.value = 'multi'; abUserPos.value = 'bb';
        const decision = new Promise(resolve => {
          const o = new MutationObserver(() => {
            if (abEngine.textContent.includes('最近决策')) { o.disconnect(); resolve(); }
          });
          o.observe(abEngine, { childList: true });
        });
        abStartBtn.click(); await decision;
        abStopAutoBattle();
        return [abEngine.textContent, document.getElementById('abLog').textContent];
      })()`);
      assert.ok(banner.includes(source) && log.includes(source), `${banner}\n${log}`);
      if (mode === 'error') assert.match(banner, /套餐用量已达上限/);
      assert.equal(calls, mode === 'offline' ? 0 : 1);
      if (mode === 'offline') {
        const initial = await evaluate(`abStage.querySelector('.ab-preflop-summary').textContent`);
        assert.match(initial, /UTG/);
        await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        const summaries = await evaluate(`(async () => {
          abMode.value = 'preset'; abUserPos.value = 'btn'; await abStartAutoBattle();
          const summary = () => abStage.querySelector('.ab-preflop-summary');
          const preset = summary().textContent;
          const width = summary().getBoundingClientRect().width;
          const fits = summary().scrollWidth <= summary().clientWidth;
          abStopAutoBattle();
          autoBattle.actionHistory = [
            {pos:'utg', action:'fold', street:'preflop'}, {pos:'hj', action:'fold'},
            {pos:'co', action:'raise', amount:2.5}, {pos:'btn', action:'call', amount:2.5},
            {pos:'co', action:'bet', amount:5, street:'flop'}
          ];
          abRenderScenarioInStage(); const mixed = summary().textContent;
          autoBattle.actionHistory = []; abRenderScenarioInStage();
          return [preset, width, fits, mixed, summary().textContent];
        })()`);
        assert.match(summaries[0], /BTN（你） 跟注/);
        assert.ok(summaries[1] > 0 && summaries[1] <= 390 && summaries[2]);
        assert.equal(summaries[3], '翻前行动 UTG、HJ 弃牌 → CO 加注到 2.5BB → BTN（你） 跟注 2.5BB');
        assert.match(summaries[4], /等待首位玩家行动/);
        const cards = await evaluate(`[['As','Ks'], ['Jh','Qd'], ['9s','9d']].map(hand => {
          autoBattle.board = ['Ah','5c','7d'];
          autoBattle.seats.find(s => s.isUser).holeCards = hand;
          abRenderScenarioInStage();
          return ['.hero', '.ab-hand-strip'].map(area => Array.from(abStage.querySelectorAll(area + ' .hand-card'), c => c.textContent));
        })`);
        for (const [i, expected] of [['A♠','K♠'], ['J♥','Q♦'], ['9♠','9♦']].entries()) assert.deepEqual(cards[i], [expected, expected]);
      }
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
});
