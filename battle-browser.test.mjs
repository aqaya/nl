import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

const port = process.env.CHROME_DEBUG_PORT;
const options = { skip: !port && '设置 CHROME_DEBUG_PORT 连接本机测试 Chrome', timeout: 30000 };

// In draw order (deck.pop): SB BB UTG HJ CO BTN twice, then burn/flop/burn/turn/burn/river.
const draws = ['As','Qc','Kd','9d','Ts','7c', 'Jc','Kh','Ks','9c','Th','2d',
  'Ac','5s','Jh','Qd', '3s','4c', '8h','6d'];
const deck = [...draws, ...Array.from('23456789TJQKA').flatMap(r => Array.from('shdc', s => r + s)).filter(c => !draws.includes(c))].reverse();
const holes = Object.fromEntries(['sb','bb','utg','hj','co','btn'].map((pos, i) => [pos, [draws[i], draws[i + 6]]]));
const board = [draws[13], draws[14], draws[15], draws[17], draws[19]];
const label = ([r, s]) => r + ({ s:'♠', h:'♥', d:'♦', c:'♣' })[s];
const cardPattern = c => new RegExp(`(?:\\b${c}\\b|${label(c)})`);

async function browser(t, url, mobile) {
  const chrome = `http://127.0.0.1:${port}`;
  const page = await (await fetch(`${chrome}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open');
  t.after(async () => { ws.close(); await fetch(`${chrome}/json/close/${page.id}`); });
  let seq = 0, loaded;
  const pending = new Map();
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
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = condition => evaluate(`new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => { observer.disconnect(); reject(Error(${JSON.stringify(`Timed out waiting for ${condition}`)} + ': ' + abStatus.textContent)); }, 5000);
    function check() {
      if (${condition}) { clearTimeout(timeout); observer.disconnect(); resolve(); }
    }
    observer.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
    check();
  })`);
  // HTMLElement.click() also works on hidden/covered controls; hit-test the real entry points.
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
  const click = async selector => {
    const point = await hitPoint(selector);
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
    assert.equal(await evaluate(`document.querySelector('#analysisPage .tools-tabs').checkVisibility()`), selected === 'analysis');
  };
  await command('Page.enable');
  if (mobile) await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const ready = new Promise(resolve => { loaded = resolve; });
  await command('Page.navigate', { url });
  await ready;
  // Replace only the shuffle, not dealing, timers, seat selection, history or settlement.
  await evaluate(`{ const order = ${JSON.stringify(deck)}; abShuffle = cards => cards.sort((a,b) => order.indexOf(a) - order.indexOf(b)); window.confirm = () => true; }`);
  const start = async pos => { await evaluate(`abUserPos.value = ${JSON.stringify(pos)}`); await click('#abStartBtn'); };
  const history = () => evaluate('autoBattle.actionHistory.map(({street,pos,action,amount}) => [street,pos,action,amount])');
  const score = () => evaluate(`['abHands', 'abWins', 'abNet', 'abWinRate'].map(id => document.getElementById(id).textContent)`);
  const hero = async (street, action) => {
    await waitFor(`autoBattle.street === '${street}' && abStatus.textContent.includes('轮到你行动') && abActions.querySelector('[data-ab-action="${action}"]')`);
    return evaluate('abStatus.textContent');
  };
  return { evaluate, waitFor, hitPoint, click, arrow, tab, assertPage, start, history, score, hero };
}

async function arena(t, mode) {
  let sharing = mode === 'error';
  const decisions = [], coaches = [], queue = [], calls = [], gates = [];
  const server = battleServer({ logger: r => { if (r.route === 'battle' && r.event === 'end') calls.push(r.kind); }, client: {
    getSession: async () => ({ status: sharing ? 'connected' : 'disconnected', sharing }),
    signIn: async () => { sharing = true; }, listModels: async () => [{ slug: 'test-model' }],
    streamResponse: async ({ instructions, input }) => {
      const prompt = input.map(message => message.content).join('\n');
      if (instructions.includes('点评')) {
        const reply = Promise.withResolvers();
        coaches.push({ prompt, ...reply });
        server.emit('coach');
        const { text } = await reply.promise;
        return { text: JSON.stringify({ comment: text, rationale: '测试点评依据' }) };
      }
      assert.match(instructions, /训练对手/);
      decisions.push(prompt);
      if (mode === 'error') throw Object.assign(Error(), { status: 429 });
      const step = queue.shift();
      assert.ok(step, 'unexpected model turn');
      step.started.resolve();
      if (step.gate) await step.gate.promise;
      return { text: JSON.stringify({ action: step.action, amount: step.amount, rationale: '测试决策依据' }) };
    },
  } });
  const plan = (action, amount = 0, hold = false) => {
    const step = { action, amount, started: Promise.withResolvers(), gate: hold && Promise.withResolvers() };
    queue.push(step);
    if (hold) gates.push(step.gate);
    return step;
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    for (const coach of coaches) coach.resolve({ text: '测试结束' });
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const app = await browser(t, `http://127.0.0.1:${server.address().port}/`, mode === 'offline');
  const submit = selector => Promise.all([once(server, 'coach', { signal: AbortSignal.timeout(5000) }), app.click(selector)]);
  await app.assertPage('analysis');
  assert.equal(await app.evaluate(`document.querySelector('#abMode, #abPracticePanel') === null`), true);
  await app.hitPoint(app.tab('analysis'), false);
  await app.hitPoint(app.tab('arena'), false);
  return { ...app, decisions, coaches, calls, plan, submit };
}

const action = name => `#abActions [data-ab-action="${name}"]`;
const row = i => `document.querySelectorAll('#abCoach li')[${i}]`;
const summary = `abStage.querySelector('.ab-preflop-summary')`;
const first = /本街你先行动/;

test('浏览器模型日志与每次实际请求及完整回复一致，不含鉴权头', options, async t => {
  const { evaluate } = await arena(t, 'offline');
  const { logs, bodies, result } = await evaluate(`(async () => {
    const logs = [], bodies = [];
    document.getElementById('apiKeyInput').value = 'private-test-key';
    console.log = (...args) => logs.push(args);
    window.fetch = async (_, init) => {
      bodies.push(init.body);
      if (bodies.length === 1) return new Response('max_tokens', { status: 400 });
      return new Response(['跟注', '合理。'].map(text => 'data: ' + JSON.stringify({
        type: 'content_block_delta', delta: { type: 'text_delta', text }
      })).join('\\n\\n'));
    };
    const result = await llmRequest({ system: '教练', userPrompt: '分析牌局', maxTokens: 16384 });
    return { logs, bodies, result };
  })()`);
  assert.deepEqual(bodies.map(b => JSON.parse(b).max_tokens), [16384, 8192]);
  assert.deepEqual(logs.map(([, event, value]) => [event, value]), [['input', bodies[0]], ['input', bodies[1]], ['output', '跟注合理。']]);
  assert.equal(new Set(logs.map(([id]) => id)).size, 1);
  assert.equal(result.text, '跟注合理。');
  assert.doesNotMatch(JSON.stringify(logs), /private-test-key|x-api-key/);
});

test('训练发牌：各深度与位置按 80% 命中，自定义范围按组合及频率抽样', options, async t => {
  const { evaluate, click, tab, start, hero } = await arena(t, 'offline');
  const results = await evaluate(`(() => {
    const random = Math.random;
    let seed = 123456;
    Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2**32;
    try {
      const hits = [];
      for (const game of ['6max-100bb','6max-50bb','6max-25bb','6max-200bb']) {
        const rangeGame = game === '6max-200bb' ? '6max-100bb' : game;
        for (const pos of AB_POSITIONS_6MAX) {
          const entry = RANGE_DB[rangeGame][pos === 'hj' && rangeGame !== '6max-100bb' ? 'mp' : pos];
          const range = parseRangeString(pos === 'bb' ? entry.defend : entry.open);
          let count = 0;
          for (let i = 0; i < 1000; i++) count += Number(range.get(abHoleCardsToKey(abPickHeroCards(game,pos))) > 0);
          hits.push(count);
        }
      }
      _savePresetToLS('utg', 'AA, AKo:25, AKs:0');
      const counts = {AA:0, AKo:0};
      for (let i = 0; i < 3000; i++) {
        const key = abHoleCardsToKey(abPickHeroCards('6max-25bb','utg'));
        if (key in counts) counts[key]++;
      }
      return {hits, counts};
    } finally { Math.random = random; }
  })()`);
  assert.ok(results.hits.every(n => n > 750 && n < 850), String(results.hits));
  assert.ok(Math.abs(results.counts.AA - 1600) < 100);
  assert.ok(Math.abs(results.counts.AKo - 800) < 100);
  await click(tab('arena'));
  await evaluate(`{ _savePresetToLS('utg', 'AA'); const random = Math.random; Math.random = () => { Math.random = random; return 0.79999; }; }`);
  assert.equal(await evaluate('abGameType.value'), '6max-100bb');
  await evaluate(`abGameType.value = '6max-200bb'`);
  await start('utg'); await hero('preflop','call');
  assert.deepEqual(await evaluate('[autoBattle.pot, ...autoBattle.seats.map(s => s.stack)]'), [1.5,200,200,200,200,199.5,199]);
  assert.match(await evaluate('abStage.textContent'), /6人 200BB/);
  assert.equal(await evaluate(`abActions.querySelector('[data-ab-size]').lastElementChild.value`), '200');
  assert.deepEqual(await evaluate(`[abHoleCardsToKey(autoBattle.seats.find(s => s.isUser).holeCards), new Set([...autoBattle.deck, ...autoBattle.seats.flatMap(s => s.holeCards)]).size]`), ['AA',52]);
});

test('完整六人桌：逐轮发牌、真实下注线、跨街行动摘要及独立点评', options, async t => {
  const { evaluate, waitFor, click, tab, arrow, assertPage, start, history, score, hero, decisions, coaches, calls, plan, submit } = await arena(t, 'model');
  await click('.tools-tabs [data-tool="potodds"]');
  await click(tab('analysis'));
  await arrow('ArrowRight'); await assertPage('arena', true);
  await arrow('ArrowLeft'); await assertPage('analysis', true);
  assert.equal(await evaluate(`document.querySelector('.tools-tabs .active').dataset.tool`), 'potodds');
  await click(tab('arena'));
  assert.match(await evaluate('abEngine.textContent'), /尚未授权/);
  await click('#abLogin');
  await waitFor(`abEngine.textContent.includes('ChatGPT 套餐 · test-model')`);

  const utg = plan('raise', 3, true);
  plan('call'); plan('fold'); // HJ, CO; BTN is the human.
  plan('fold'); plan('fold'); // SB, BB after BTN calls. Three players see the flop.
  plan('bet', 2); plan('call'); // UTG bets and HJ calls before BTN raises.
  plan('raise', 8); plan('fold'); // UTG reopens the betting and HJ folds.
  plan('check'); plan('check'); // UTG on the turn and river.
  await evaluate(`abPickHeroCards = () => ${JSON.stringify(holes.btn)}`);
  await start('btn'); await utg.started.promise;
  assert.deepEqual(await history(), []);
  assert.equal(await evaluate('autoBattle.seats[autoBattle.actorIdx].pos'), 'utg');
  assert.equal(await evaluate('autoBattle.seats.filter(s => !s.folded).length'), 6);
  assert.deepEqual(await evaluate('Object.fromEntries(autoBattle.seats.map(s => [s.pos,s.holeCards]))'), holes);
  assert.deepEqual(await evaluate('[autoBattle.pot, autoBattle.board, autoBattle.deck]'), [1.5, [], deck.slice(0,-12)]);
  assert.match(await evaluate(`${summary}.textContent`), /等待首位玩家行动/);
  utg.gate.resolve();
  assert.match(await hero('preflop','call'), /UTG 加注到 3(?:\.0)?BB.*HJ 跟注 3(?:\.0)?BB.*CO 弃牌/);
  assert.deepEqual(await history(), [['preflop','utg','raise',3],['preflop','hj','call',3],['preflop','co','fold',0]]);
  assert.match(await evaluate('abEngine.textContent'), /ChatGPT 模型决策/);
  assert.match(await evaluate(`document.getElementById('abLog').textContent`), /ChatGPT 模型决策/);
  // The turn remains parked even after visiting analysis and coming back.
  const navigate = async () => {
    const state = () => evaluate(`[autoBattle.street, autoBattle.actorIdx, autoBattle.pot, autoBattle.actionHistory, autoBattle.board, abCoach.textContent]`);
    const before = await state();
    await click(tab('analysis')); await assertPage('analysis');
    await click(tab('arena')); await assertPage('arena');
    assert.deepEqual(await state(), before);
  };
  // Leave the human turn unanswered for longer than the normal inter-action delay.
  // Clicking immediately at every turn could hide an independently scheduled auto-action.
  await Promise.all([navigate(), new Promise(resolve => setTimeout(resolve, 550))]);
  assert.equal(decisions.length, 3);
  assert.equal((await history()).length, 3);
  assert.equal(coaches.length, 0);
  await submit(action('call'));
  coaches[0].resolve({ text: '记录翻前跟注。' });
  assert.match(await hero('flop','call'), /UTG 下注 2(?:\.0)?BB.*HJ 跟注 2(?:\.0)?BB/);
  const preflop = await evaluate(`${summary}.textContent`);
  assert.match(preflop, /UTG 加注到 3(?:\.0)?BB.*HJ 跟注 3(?:\.0)?BB.*CO 弃牌.*BTN（你） 跟注 3(?:\.0)?BB.*SB、BB 弃牌/);
  assert.deepEqual(await evaluate('autoBattle.board'), board.slice(0,3));
  await evaluate(`{ const size = abActions.querySelector('[data-ab-size]'); size.value = '4'; size.dispatchEvent(new Event('change')); }`);
  assert.equal(coaches.length, 1, 'size selection is not a submission');
  await submit('#abActions [data-ab-confirm]'); // Hold this coach response across streets and tab switches.
  const prompt = coaches[1].prompt;
  for (const c of [...holes.btn,...board.slice(0,3)]) assert.match(prompt, cardPattern(c));
  for (const c of [...Object.entries(holes).filter(([p]) => p !== 'btn').flatMap(([,cards]) => cards), ...board.slice(3)]) assert.doesNotMatch(prompt, cardPattern(c));
  assert.match(prompt, /btn/i);
  assert.match(prompt, /"action":"raise","amount":4/);
  const reraised = await hero('flop','call');
  assert.match(reraised, /UTG 加注到 8(?:\.0)?BB.*HJ 弃牌/);
  assert.doesNotMatch(reraised, /UTG 下注 2|HJ 跟注|CO/);
  await submit(action('call'));
  coaches[2].reject(Object.assign(Error(), { status: 429 }));
  await waitFor(`${row(2)} && /失败|不可用|限流|上限|暂未/.test(${row(2)}.textContent)`);
  const turn = await hero('turn','check');
  assert.match(turn, /UTG (过牌|看牌)/);
  assert.doesNotMatch(turn, /加注|跟注/);
  assert.deepEqual(await evaluate('autoBattle.board'), board.slice(0,4));
  await navigate();
  const advice = '考虑尺度。<b data-coach-marker>不是标记</b>';
  await click(tab('analysis')); coaches[1].resolve({ text: advice });
  await waitFor(`${row(1)}.textContent.includes(${JSON.stringify(advice)})`);
  await click(tab('arena'));
  assert.match(await evaluate(`${row(1)}.textContent`), /翻牌.*加注/);
  assert.equal(await evaluate(`document.querySelector('#abCoach [data-coach-marker]') === null && ${row(1)}.checkVisibility()`), true);
  assert.ok(!(await evaluate(`${row(2)}.textContent`)).includes(advice));
  await submit(action('check')); coaches[3].resolve({ text: '记录转牌过牌。' });
  assert.match(await hero('river','check'), /UTG (过牌|看牌)/);
  assert.deepEqual(await evaluate('[autoBattle.board,autoBattle.deck]'), [board, deck.slice(0,-20)]);
  const liveCards = await evaluate('[...autoBattle.seats.flatMap(s => s.holeCards), ...autoBattle.board, ...autoBattle.deck]');
  assert.equal(liveCards.length, 49);
  assert.equal(new Set([...liveCards, ...[12,16,18].map(i => draws[i])]).size, 52);
  assert.equal(await evaluate(`${summary}.textContent`), preflop);
  assert.deepEqual(await evaluate(`[...abStage.querySelectorAll('.hero .hand-card, .ab-hand-strip .hand-card')].map(c => c.textContent)`), [...holes.btn,...holes.btn].map(label));
  const colors = await evaluate(`Array.from(abStage.querySelectorAll('.hand-card'), c => [c.textContent.slice(-1), getComputedStyle(c).color])`);
  assert.equal(new Set(colors.map(([s]) => s)).size, 4);
  for (const [s,c] of colors) assert.equal(c, ['♠','♣'].includes(s) ? 'rgb(45, 52, 54)' : 'rgb(214, 48, 49)', s);
  // Await the actual async UI continuation, not a sleep, when delivering a stale reply below.
  await evaluate(`{ const coach = abCoachAction; abCoachAction = (...args) => window.lastCoach = coach(...args); }`);
  await submit(action('check'));
  await waitFor('autoBattle.handOver && !abAgainBtn.disabled');
  assert.deepEqual((await history()).slice(6), [
    ['flop','utg','bet',2], ['flop','hj','call',2], ['flop','btn','raise',4], ['flop','utg','raise',8], ['flop','hj','fold',0], ['flop','btn','call',4],
    ['turn','utg','check',0], ['turn','btn','check',0], ['river','utg','check',0], ['river','btn','check',0],
  ]);
  assert.deepEqual(decisions.map(p => p.match(/位置: (\w+)/)?.[1]), ['UTG','HJ','CO','SB','BB','UTG','HJ','UTG','HJ','UTG','UTG']);
  const liveSeats = prompt => prompt.match(/未弃牌座位及剩余筹码：([^\n]+)/)[1].split('，').map(s => s.split(' ')[0]);
  assert.deepEqual(liveSeats(decisions[0]).sort(), ['BB','BTN','CO','HJ','SB','UTG']);
  assert.deepEqual(liveSeats(decisions[5]).sort(), ['BTN','HJ','UTG']);
  for (const p of decisions) for (const c of holes.btn) assert.doesNotMatch(p, cardPattern(c));
  for (const c of holes.utg) assert.match(decisions[5], cardPattern(c));
  assert.equal(await evaluate(`abStage.querySelectorAll('.battle-seat:not(.hero) .hand-card').length`), 10);
  const completed = await score();
  assert.equal(completed[0], '1');
  assert.equal(Number(completed[2]), -11, 'BTN invested 3 preflop and 8 on the flop; KK wins');
  await click(tab('analysis')); await click(tab('arena'));
  assert.deepEqual(await score(), completed);
  await start('utg');
  assert.match(await hero('preflop','call'), first);
  coaches[4].resolve({ text: '上手的河牌点评' });
  await evaluate('window.lastCoach');
  assert.equal(await evaluate(`document.querySelectorAll('#abCoach li').length`), 0);
  assert.doesNotMatch(await evaluate('abCoach.textContent'), /上手的河牌点评/);
  assert.deepEqual(await score(), completed);
  await click('#abStopBtn');
  assert.equal(await evaluate(`abStage.querySelectorAll('.battle-seat:not(.hero) .hand-card').length`), 0);
  assert.deepEqual(calls.sort(), [...Array(decisions.length).fill('decision'), ...Array(5).fill('coach')].sort(), 'no preset requests');
});

test('玩家弃牌后旁观：AI 继续到摊牌，或只剩一人时直接收池', options, async t => {
  const { evaluate, click, tab, start, hero, score, history, decisions, coaches, plan, submit, waitFor } = await arena(t, 'model');
  await click(tab('arena')); await click('#abLogin'); await waitFor('abLogin.hidden');
  plan('raise', 2); plan('call'); plan('fold'); plan('fold');
  const bb = plan('fold', 0, true);
  plan('allin'); const hj = plan('call', 0, true);
  const checkOpponentCards = async positions => {
    const seats = await evaluate(`Array.from(abStage.querySelectorAll('.battle-seat:not(.hero)'), el => {
      const pos = el.querySelector('.seat-name').textContent.toLowerCase();
      const chips = Array.from(el.querySelectorAll('.seat-cards .hand-card'), c => c.checkVisibility() && c.textContent);
      return [pos, chips, autoBattle.seats.find(s => s.pos === pos).holeCards];
    })`);
    assert.equal(seats.length, 5);
    for (const [pos, chips, dealt] of seats) assert.deepEqual(chips, positions.includes(pos) ? dealt.map(label) : [], pos);
  };
  await start('sb'); await hero('preflop','fold');
  await checkOpponentCards([]);
  const before = await score();
  await submit(action('fold')); await bb.started.promise;
  await checkOpponentCards(['utg','hj','bb']);
  assert.match(await evaluate('abStatus.textContent'), /你已弃牌，旁观中。AI BB/);
  assert.equal(await evaluate('autoBattle.active && abAgainBtn.disabled && !abActions.childElementCount && !abResult.checkVisibility()'), true);
  assert.deepEqual(await score(), before);
  coaches[0].resolve({ text: '记录弃牌。' });
  await waitFor(`${row(0)}.textContent.includes('记录弃牌')`);
  bb.gate.resolve(); await hj.started.promise;
  await checkOpponentCards(['utg','hj']);
  hj.gate.resolve();
  await waitFor('autoBattle.handOver && !abAgainBtn.disabled');
  await checkOpponentCards(['utg','hj','co','btn','bb']);
  assert.deepEqual((await history()).slice(4).map(([street,pos,act]) => [street,pos,act]), [
    ['preflop','sb','fold'], ['preflop','bb','fold'], ['flop','utg','allin'], ['flop','hj','call'],
  ]);
  assert.equal(decisions.length, 7);
  assert.equal(await evaluate('autoBattle.board.length'), 5);
  assert.deepEqual((await score()).slice(0,3), ['1','0','-0.5']);
  assert.equal(await evaluate('autoBattle.seats.reduce((sum,s) => sum + s.stack, 0)'), 600);

  plan('raise', 3); for (let i = 0; i < 4; i++) plan('fold');
  await start('bb'); await hero('preflop','fold');
  await checkOpponentCards([]);
  await submit(action('fold')); coaches[1].resolve({ text: '记录弃牌。' });
  await waitFor('autoBattle.handOver && !abAgainBtn.disabled');
  await checkOpponentCards(['utg','hj','co','btn','sb']);
  assert.match(await evaluate('document.getElementById("abLog").textContent'), /赢家: UTG/);
  assert.deepEqual(await evaluate('autoBattle.board'), []);
  assert.equal(decisions.length, 12);
  assert.deepEqual((await score()).slice(0,3), ['2','0','-1.5']);
});

for (const [mode, source] of [['error','本地策略（ChatGPT 回退）'], ['offline','本地策略（离线）']]) {
  test(`决策来源与玩家点评：${source}`, options, async t => {
    const { evaluate, waitFor, click, tab, hitPoint, start, hero, score, decisions, calls } = await arena(t, mode);
    const width = async () => assert.ok(await evaluate('document.scrollingElement.scrollWidth <= 390'), 'mobile horizontal overflow');
    if (mode === 'offline') await width();
    await click(tab('arena'));
    const fields = await evaluate(`Array.from(document.querySelectorAll('.arena-field :is(label, select)'), el => {
      const { left, right, top, height } = el.getBoundingClientRect();
      return { left, right, center: top + height / 2 };
    })`);
    assert.equal(fields.length, 4);
    assert.ok(fields.every((f, i) => Math.abs(f.center - fields[0].center) <= 1 && (!i || f.left >= fields[i-1].right)), 'both labels and selects should share one row in reading order');
    await hitPoint('#abGameType'); await hitPoint('#abUserPos');
    if (mode === 'offline') { await width(); await hitPoint('#abStartBtn'); }
    await start('hj');
    await hero('preflop','call'); // UTG has acted; no timing race with a second AI decision.
    const tableScale = await evaluate(`(() => {
      const table = abStage.querySelector('.battle-table-wrap');
      const scaled = table.getBoundingClientRect();
      table.style.cssText = 'zoom:1; width:auto';
      const original = table.getBoundingClientRect();
      table.removeAttribute('style');
      return [scaled.width / original.width, scaled.height / original.height];
    })()`);
    assert.ok(tableScale.every(ratio => Math.abs(ratio - 1) < 0.01), String(tableScale));
    const banner = await evaluate('abEngine.textContent');
    assert.ok(banner.includes(source) && (await evaluate(`document.getElementById('abLog').textContent`)).includes(source), banner);
    if (mode === 'error') assert.match(banner, /套餐用量已达上限/);
    assert.equal(decisions.length, mode === 'error' ? 1 : 0);
    if (mode === 'offline') {
      await width(); await hitPoint('#abStopBtn');
      assert.equal(await evaluate(`${summary}.scrollWidth <= ${summary}.clientWidth`), true);
      await click(action('fold'));
      await waitFor(`${row(0)} && /离线|未连接/.test(${row(0)}.textContent)`);
      await click(tab('analysis')); await click(tab('arena'));
      assert.equal(await evaluate(`${row(0)}.checkVisibility()`), true);
    }
    const before = await score();
    await click('#abStopBtn');
    assert.match(await evaluate('abStatus.textContent'), /不计入成绩/);
    assert.deepEqual(await score(), before);
    assert.deepEqual(calls, mode === 'error' ? ['decision'] : [], 'offline mode must not contact the model');
  });
}
