import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

const port = process.env.CHROME_DEBUG_PORT;
test('对战牌面、对手决策来源和独立的玩家行动点评', { skip: !port && '设置 CHROME_DEBUG_PORT 连接本机测试 Chrome', timeout: 30000 }, async t => {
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
  // Observe before testing the condition, so fast replies and street transitions aren't missed.
  const waitFor = condition => evaluate(`new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => { observer.disconnect(); reject(Error(${JSON.stringify(`Timed out waiting for ${condition}`)})); }, 5000);
    function check() {
      if (${condition}) { clearTimeout(timeout); observer.disconnect(); resolve(); }
    }
    observer.observe(document.getElementById('autoBattleWrap'), { childList: true, subtree: true, characterData: true });
    check();
  })`);
  // HTMLElement.click() also works on hidden controls. Hit-test the actual entry points instead.
  const hitPoint = async (selector, scroll = true) => {
    const point = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return null;
      if (${scroll}) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return r.width && r.height && r.left >= 0 && r.right <= innerWidth &&
        el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    assert.ok(point, `${selector} should be reachable`);
    return point;
  };
  const click = async (selector, scroll = true) => {
    const point = await hitPoint(selector, scroll);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  };
  const arrow = async key => {
    for (const type of ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', { type, key, code: key });
  };
  const tab = name => `.header #${name}Tab`;
  const assertPage = async (selected, checkFocus = false) => {
    for (const name of ['analysis', 'arena']) {
      const active = name === selected;
      const state = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(tab(name))});
        const panel = document.getElementById('${name}Page');
        return [el.closest('[role="tablist"]') !== null, el.getAttribute('role'), el.getAttribute('aria-controls'),
          el.getAttribute('aria-selected'), el.tabIndex, panel.getAttribute('role'), panel.getAttribute('aria-labelledby'),
          panel.checkVisibility(), document.activeElement === el];
      })()`);
      const focused = state.pop();
      assert.deepEqual(state, [true, 'tab', `${name}Page`, String(active), active ? 0 : -1, 'tabpanel', `${name}Tab`, active], `${name} tab/panel`);
      if (active && checkFocus) assert.ok(focused, `keyboard focus should follow selection to ${name}`);
    }
    assert.equal(await evaluate(`document.querySelector('#arenaPage #autoBattleWrap').checkVisibility()`), selected === 'arena');
    assert.equal(await evaluate(`document.querySelector('#analysisPage #battleStartBtn').checkVisibility()`), selected === 'analysis');
  };
  const assertMobileWidth = async () => {
    const width = await evaluate('document.scrollingElement.scrollWidth');
    assert.ok(width <= 390, `390px viewport has ${width}px of content`);
  };
  const score = () => evaluate(`['abHands', 'abWins', 'abNet', 'abWinRate'].map(id => document.getElementById(id).textContent)`);
  await command('Page.enable');
  for (const [mode, source] of [['model', 'ChatGPT 模型决策'], ['error', '本地策略（ChatGPT 回退）'], ['offline', '本地策略（离线）']]) {
    let sharing = mode === 'error', presets = 0, requests = 0;
    const preset = { heroCards: ['As','Ks'], villainCards: ['Qd','Qc'], flop: ['Ah','Kh','Qh'],
      actions: [{ pos: 'utg', act: 'raise', to: 2.5 }, { pos: 'sb', act: 'call' }] };
    const decisions = [], coaches = [];
    const server = battleServer({ logger: () => {}, client: {
      getSession: async () => ({ status: sharing ? 'connected' : 'disconnected', sharing }),
      signIn: async () => { sharing = true; },
      listModels: async () => [{ slug: 'test-model' }],
      streamResponse: async ({ instructions, input }) => {
        if (instructions.includes('翻前场景')) {
          presets++;
          return { text: JSON.stringify(preset) };
        }
        const prompt = input.map(message => message.content).join('\n');
        if (instructions.includes('点评')) {
          const reply = Promise.withResolvers();
          coaches.push({ prompt, ...reply });
          server.emit('coach');
          return reply.promise;
        }
        assert.match(instructions, /训练对手/);
        decisions.push(prompt);
        if (mode === 'error') throw Object.assign(Error(), { status: 429 });
        return { text: JSON.stringify({ action: presets ? 'check' : 'call' }) };
      },
    } });
    server.on('request', req => { if (req.url === '/api/battle') requests++; });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      if (mode === 'offline') {
        await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      }
      const ready = new Promise(resolve => { loaded = resolve; });
      await command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
      await ready;
      await assertPage('analysis');
      await hitPoint(tab('analysis'), false);
      await hitPoint(tab('arena'), false);
      if (mode === 'model') {
        await click('.tools-tabs [data-tool="potodds"]');
        await assertPage('analysis');
        await click(tab('analysis'));
        await arrow('ArrowRight');
        await assertPage('arena', true);
        await arrow('ArrowLeft');
        await assertPage('analysis', true);
        assert.equal(await evaluate(`document.querySelector('.tools-tabs .active').dataset.tool`), 'potodds');
        assert.equal(await evaluate(`document.getElementById('tool-potodds').checkVisibility()`), true);
      }
      if (mode === 'offline') await assertMobileWidth();
      await click(tab('arena'));
      await assertPage('arena');
      if (mode === 'offline') {
        await assertMobileWidth();
        await hitPoint('#abStartBtn');
      }
      const before = await evaluate('abEngine.textContent');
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
        const panel = `document.querySelector('#abCoach')`;
        const row = index => `${panel}.querySelectorAll('li')[${index}]`;
        const checkButton = `abActions.querySelector('[data-ab-action="check"]')`;
        const handState = () => evaluate(`(() => {
          const { active, handOver, street, actorIdx, pot, board, seats, actionHistory, stats } = autoBattle;
          return { active, handOver, street, actorIdx, pot, board, seats, actionHistory, stats };
        })()`);
        const roundTrip = async () => {
          const hand = await handState(), rows = await evaluate(`${panel}.textContent`), stats = await score();
          assert.ok(hand.active && !hand.handOver);
          await click(tab('analysis'));
          await assertPage('analysis');
          await click(tab('arena'));
          await assertPage('arena');
          assert.deepEqual(await handState(), hand, 'navigation must not advance, stop or redeal the hand');
          assert.equal(await evaluate(`${panel}.textContent`), rows, 'navigation must preserve coach entries');
          assert.deepEqual(await score(), stats);
          await hitPoint('#abActions [data-ab-action="check"]');
        };
        await roundTrip(); // SB has not submitted a single action yet.
        const checkForCoach = () => Promise.all([
          once(server, 'coach', { signal: AbortSignal.timeout(5000) }),
          evaluate(`${checkButton}.click()`),
        ]);
        await evaluate(`const size = abActions.querySelector('[data-ab-size]');
          size.selectedIndex = 1; size.dispatchEvent(new Event('change'));`);
        assert.equal(await evaluate(`${panel}.querySelectorAll('li').length`), 0);
        assert.equal(coaches.length, 0, 'preset actions, opponent actions and size selection are not player submissions');

        await checkForCoach();
        const cardPattern = ([rank, suit]) => new RegExp(`(?:\\b${rank}${suit}\\b|${rank}${({s:'♠', h:'♥', d:'♦', c:'♣'})[suit]})`);
        for (const card of [...preset.heroCards, ...boards[1]]) assert.match(coaches[0].prompt, cardPattern(card));
        for (const card of preset.villainCards) assert.doesNotMatch(coaches[0].prompt, cardPattern(card));
        assert.match(coaches[0].prompt, /check|看牌|过牌/i);
        assert.match(coaches[0].prompt, /\bSB\b|小盲/i);
        // Reaching the user's next turn proves UTG actually acted while the flop reply is held.
        await waitFor(`autoBattle.street === 'turn' && ${checkButton}`);
        assert.equal(await evaluate(`${panel}.querySelectorAll('li').length`), 1);
        await roundTrip(); // The flop coach is still pending when the player comes back.
        assert.equal(decisions.length, 2);
        assert.match(decisions[1], /底牌: Q♦ Q♣/);
        assert.doesNotMatch(decisions[1], /[AK]♠|\b(?:As|Ks)\b/);

        await checkForCoach();
        coaches[1].reject(Object.assign(Error(), { status: 429 }));
        await waitFor(`${row(1)} && /失败|不可用|限流|上限|暂未/.test(${row(1)}.textContent)`);
        await waitFor(`autoBattle.street === 'river' && ${checkButton}`);
        assert.equal(decisions.length, 3, 'a failed coach request must not disable model decisions');
        const advice = '保留听牌。<b data-coach-marker>不是标记</b>';
        await click(tab('analysis'));
        coaches[0].resolve({ text: advice }); // The older reply arrives while the arena is hidden.
        await waitFor(`${row(0)} && ${row(0)}.textContent.includes(${JSON.stringify(advice)})`);
        await click(tab('arena'));
        await assertPage('arena');
        assert.match(await evaluate(`${row(0)}.textContent`), /翻牌.*(?:看牌|过牌)/);
        assert.match(await evaluate(`${row(1)}.textContent`), /转牌.*(?:看牌|过牌)/);
        assert.equal(await evaluate(`${row(0)}.checkVisibility()`), true);
        assert.equal(await evaluate(`${panel}.querySelector('[data-coach-marker]') === null`), true);
        assert.equal(await evaluate(`${row(1)}.textContent.includes(${JSON.stringify(advice)})`), false);

        // Observe the old action's completion in the browser, including its DOM updates.
        await evaluate(`const coachAction = abCoachAction;
          abCoachAction = (...args) => window.staleCoachAction = coachAction(...args);`);
        await checkForCoach();
        await evaluate('abStopAutoBattle()');

        preset.villainCards = ['As','Qc']; // duplicates hero's ace across hands
        const fallback = await deal(false);
        assert.equal(presets, 3);
        assert.match(fallback.presetSource, /本地/);
        assert.equal(fallback.active.length, 2);
        verifyDeck(fallback);
        coaches[2].resolve({ text: '不应出现在新手牌中的点评' });
        await evaluate('window.staleCoachAction');
        assert.equal(await evaluate(`${panel}.querySelectorAll('li').length`), 0);
        assert.doesNotMatch(await evaluate(`${panel}.textContent`), /不应出现在新手牌中的点评/);
        assert.equal(coaches.length, 3);
        await evaluate('abStopAutoBattle()');
      }
      if (mode === 'offline') {
        const initial = await evaluate(`abStage.querySelector('.ab-preflop-summary').textContent`);
        assert.match(initial, /UTG/);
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

        await evaluate(`abMode.value = 'multi'; abMode.dispatchEvent(new Event('change'));
          abUserPos.value = 'utg';`);
        await click('#abStartBtn');
        await assertMobileWidth();
        await hitPoint('#abStopBtn');
        await click('#abActions [data-ab-action="fold"]');
        await waitFor('autoBattle.handOver');
        const completedScore = await score();
        assert.ok(Number(completedScore[0]) > 0, 'verify a nonzero score survives navigation');
        await click(tab('analysis'));
        await assertPage('analysis');
        await click(tab('arena'));
        await assertPage('arena');
        assert.deepEqual(await score(), completedScore);
        await hitPoint('#abAgainBtn');
        assert.match(await evaluate(`document.querySelector('#abCoach li').textContent`), /离线|未连接/);
        assert.equal(requests, 0, 'offline player action must not request coaching');
      }
    } finally {
      for (const coach of coaches) coach.resolve({ text: '测试结束' });
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
