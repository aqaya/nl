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
    let sharing = mode === 'error', presets = 0, requests = 0;
    const decisions = [];
    const preset = { heroCards: ['As','Ks'], villainCards: ['Qd','Qc'], flop: ['Ah','Kh','Qh'],
      actions: [{ pos: 'utg', act: 'raise', to: 2.5 }, { pos: 'sb', act: 'call' }] };
    const server = battleServer({ client: {
      getSession: async () => ({ status: sharing ? 'connected' : 'disconnected', sharing }),
      signIn: async () => { sharing = true; },
      listModels: async () => [{ slug: 'test-model' }],
      streamResponse: async ({ instructions, input }) => {
        if (instructions.includes('翻前场景')) {
          presets++;
          return { text: JSON.stringify(preset) };
        }
        assert.match(instructions, /训练对手/);
        decisions.push(input.map(message => message.content).join('\n'));
        if (mode === 'error') throw Object.assign(Error(), { status: 429 });
        return { text: JSON.stringify({ action: presets ? 'check' : 'call' }) };
      },
    } });
    server.on('request', req => { if (req.url === '/api/battle') requests++; });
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
      }
      const waitForDecision = `new Promise(resolve => {
          const o = new MutationObserver(() => {
            if (abEngine.textContent.includes('最近决策')) { o.disconnect(); resolve(); }
          });
          o.observe(abEngine, { childList: true });
        })`;
      const [banner, log] = await evaluate(`(async () => {
        abMode.value = 'multi'; abUserPos.value = 'bb';
        const decision = ${waitForDecision};
        abStartBtn.click(); await decision;
        abStopAutoBattle();
        return [abEngine.textContent, document.getElementById('abLog').textContent];
      })()`);
      assert.ok(banner.includes(source) && log.includes(source), `${banner}\n${log}`);
      if (mode === 'error') assert.match(banner, /套餐用量已达上限/);
      assert.equal(decisions.length, mode === 'offline' ? 0 : 1);
      assert.equal(presets, 0);
      if (mode === 'model') {
        // Control only the shuffle; the app must remove all hole cards, burn, then deal the flop.
        const deal = async reverse => evaluate(`(async () => {
          abMode.value = 'preset'; abUserPos.value = 'sb';
          const shuffle = abShuffle;
          let shuffled;
          abShuffle = deck => { if (${reverse}) deck.reverse(); shuffled = deck.slice(); return deck; };
          try { await abStartAutoBattle(); } finally { abShuffle = shuffle; }
          const { seats, board, deck, presetSource, actionHistory } = autoBattle;
          return { shuffled, board, deck, presetSource, actionHistory, holes: seats.flatMap(s => s.holeCards),
            active: seats.filter(s => !s.folded).map(s => [s.pos, s.holeCards, s.isUser]) };
        })()`);
        const verifyDeck = ({ holes, board, deck, shuffled }) => {
          const cards = [...holes, ...board, ...deck];
          assert.equal(holes.length, 12);
          assert.equal(cards.length, 51);
          assert.equal(new Set(cards).size, 51);
          for (const card of cards) assert.match(card, /^[2-9TJQKA][shdc]$/);
          const remaining = shuffled.filter(card => !holes.includes(card));
          remaining.pop(); // burn before the flop, not after
          assert.deepEqual(board, [remaining.pop(), remaining.pop(), remaining.pop()]);
          assert.deepEqual(deck, remaining);
        };
        const boards = [];
        for (const reverse of [false, true]) {
          const hand = await deal(reverse);
          verifyDeck(hand);
          assert.match(hand.presetSource, /ChatGPT/);
          assert.deepEqual(hand.active, [['utg', preset.villainCards, false], ['sb', preset.heroCards, true]]);
          assert.deepEqual(hand.actionHistory.map(a => [a.pos, a.action, a.amount]), [
            ['utg','raise',2.5], ['hj','fold',0], ['co','fold',0], ['btn','fold',0], ['sb','call',2], ['bb','fold',0],
          ]);
          boards.push(hand.board.slice().sort());
          if (!reverse) await evaluate('abStopAutoBattle()');
        }
        assert.notDeepEqual(boards[0], boards[1]);
        assert.equal(presets, 2);
        assert.equal(decisions.length, 1); // SB acts first; no model decision until SB checks.
        await evaluate(`(async () => {
          const decision = ${waitForDecision};
          abActions.querySelector('[data-ab-action="check"]').click(); await decision; abStopAutoBattle();
        })()`);
        assert.equal(decisions.length, 2);
        assert.match(decisions[1], /底牌: Q♦ Q♣/);
        assert.doesNotMatch(decisions[1], /[AK]♠|\b(?:As|Ks)\b/);

        preset.villainCards = ['As','Qc']; // duplicates hero's ace across hands
        const fallback = await deal(false);
        assert.equal(presets, 3);
        assert.match(fallback.presetSource, /本地/);
        assert.equal(fallback.active.length, 2);
        verifyDeck(fallback);
        await evaluate('abStopAutoBattle()');
      }
      if (mode === 'offline') {
        const initial = await evaluate(`abStage.querySelector('.ab-preflop-summary').textContent`);
        assert.match(initial, /UTG/);
        await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        const summaries = await evaluate(`(async () => {
          abMode.value = 'preset'; abUserPos.value = 'btn'; await abStartAutoBattle();
          const summary = () => abStage.querySelector('.ab-preflop-summary');
          const preset = summary().textContent, source = autoBattle.presetSource;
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
          return [preset, width, fits, mixed, summary().textContent, source];
        })()`);
        assert.match(summaries[5], /本地/);
        assert.equal(requests, 0, 'offline play must not request a preset or decision');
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
        const colors = await evaluate(`(() => {
          autoBattle.board = ['As','Kh','Qd','Jc']; abRenderScenarioInStage();
          const fixture = document.createElement('div');
          fixture.innerHTML = ['AKs','AKo','99'].map(renderHandChips).join('');
          abStage.append(fixture);
          return Array.from(abStage.querySelectorAll('.hand-card'), c => [c.textContent.slice(-1), getComputedStyle(c).color]);
        })()`);
        const red = 'rgb(214, 48, 49)', black = 'rgb(45, 52, 54)';
        assert.equal(new Set(colors.map(([suit]) => suit)).size, 4);
        for (const [suit, color] of colors) assert.equal(color, { '♠': black, '♣': black, '♥': red, '♦': red }[suit], suit);
      }
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
});
