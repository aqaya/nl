import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { battleServer } from './battle-server.mjs';

const port = process.env.CHROME_DEBUG_PORT;
const options = { skip: !port && '设置 CHROME_DEBUG_PORT 连接本机测试 Chrome', timeout: 30000 };

// In draw order (deck.pop): SB BB UTG HJ CO BTN twice, then burn/flop/burn/turn/burn/river.
const draws = ['As','Qc','Kd','9d','Ts','7c', 'Jc','Kh','Ks','9c','Th','2d',
  'Ac','5s','Jh','Qd', '3s','4c', '8h','6d'];
const makeDeck = first => [...first, ...Array.from('23456789TJQKA').flatMap(r => Array.from('shdc', s => r + s)).filter(c => !first.includes(c))].reverse();
const deck = makeDeck(draws);
const holes = Object.fromEntries(['sb','bb','utg','hj','co','btn'].map((pos, i) => [pos, [draws[i], draws[i + 6]]]));
const board = [draws[13], draws[14], draws[15], draws[17], draws[19]];
const label = ([r, s]) => r + ({ s:'♠', h:'♥', d:'♦', c:'♣' })[s];
const cardPattern = c => new RegExp(`(?:\\b${c}\\b|${label(c)})`);

async function browser(t, url, mobile, orderedDeck = deck) {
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
  const click = async (selector, count = 1) => {
    const point = await hitPoint(selector);
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
      }
    }
  };
  const arrow = async key => {
    for (const type of ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', { type, key, code: key });
  };
  const tab = name => `.header #${name}Tab`;
  const assertPage = async (selected, checkFocus = false) => {
    for (const name of ['analysis', 'tools', 'arena', 'stats', 'benchmark', 'exercise']) {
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
    assert.equal(await evaluate(`document.querySelector('#analysisPage #rangeGrid').checkVisibility()`), selected === 'analysis');
    assert.equal(await evaluate(`document.querySelector('#toolsPage .tools-tabs').checkVisibility()`), selected === 'tools');
    assert.equal(await evaluate(`document.querySelector('#statsPage #abStatsPeriod').checkVisibility()`), selected === 'stats');
  };
  await command('Page.enable');
  if (mobile) await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const ready = new Promise(resolve => { loaded = resolve; });
  await command('Page.navigate', { url });
  await ready;
  // Replace only the shuffle, not dealing, timers, seat selection, history or settlement.
  await evaluate(`{ const order = ${JSON.stringify(orderedDeck)}; abShuffle = cards => cards.sort((a,b) => order.indexOf(a) - order.indexOf(b)); window.confirm = () => true; }`);
  const start = async pos => { await evaluate(`abUserPos.value = ${JSON.stringify(pos)}`); await click('#abStartBtn'); };
  const history = () => evaluate('autoBattle.actionHistory.map(({street,pos,action,amount}) => [street,pos,action,amount])');
  const score = () => evaluate(`['abHands', 'abWins', 'abNet', 'abWinRate'].map(id => document.getElementById(id).textContent)`);
  const hero = async (street, action) => {
    await waitFor(`autoBattle.street === '${street}' && abStatus.textContent.includes('轮到你行动') && abActions.querySelector('[data-ab-action="${action}"]:enabled')`);
    return evaluate('abStatus.textContent');
  };
  const reload = async () => {
    const ready = new Promise(resolve => { loaded = resolve; });
    await command('Page.reload', { ignoreCache: true });
    await ready;
  };
  return { evaluate, waitFor, hitPoint, click, arrow, tab, assertPage, start, history, score, hero, reload };
}

async function arena(t, mode, orderedDeck, mobile = mode === 'offline', serverOptions = {}) {
  let sharing = mode === 'error' || mode === 'opponents';
  const decisions = [], coaches = [], queue = [], calls = [], gates = [];
  const saves = [], feedback = [], historyRequests = [], rounds = [], inference = [];
  const store = {
    async saveRound(r) { rounds.push(r); },
    async listRounds() { return {rows:rounds.slice(-1),hasMore:false}; },
    async saveHand(snapshot) { saves.push(snapshot); },
    async saveFeedback(row) { feedback.push(row); },
    async listHands(page) { return saves.slice((page - 1) * 20, page * 20).map(({ handId, startedAt, heroPos, net }) => ({ handId, startedAt, heroPos, net })); },
    async getHand(id) {
      const hand = saves.find(s => s.handId === id);
      return hand ? { hand, feedback: feedback.filter(f => f.handId === id) } : null;
    },
    async getStats(period, timeZone) { return { period, timeZone, rows: [] }; }, async close() {},
  };
  const server = battleServer({ history: store, minimaxApiKey: '', ...serverOptions, logger: r => { if (r.route === 'battle' && r.event === 'end') calls.push(r.kind); }, client: {
    getSession: async () => ({ status: sharing ? 'connected' : 'disconnected', sharing }),
    signIn: async () => { sharing = true; }, listModels: async () => mode === 'opponents' ? [{slug:'gpt-6.2-sol'},{slug:'MiniMax-M3'}] : [{slug:'test-model'}],
    streamResponse: async ({ instructions, input, model, effort, maxOutputTokens }) => {
      inference.push({model,effort,maxOutputTokens});
      const prompt = input.map(message => message.content).join('\n');
      if (instructions.includes('点评') || instructions.startsWith('You are a no-limit Texas Holdem coach')) {
        const reply = Promise.withResolvers();
        coaches.push({ prompt, ...reply });
        server.emit('coach');
        const { text } = await reply.promise;
        return { text: JSON.stringify({ comment: text, rationale: '测试点评依据' }) };
      }
      assert.match(instructions, /训练对手|training opponent/);
      decisions.push(prompt);
      if (mode === 'error') throw Object.assign(Error(), { status: 429 });
      const step = queue.shift();
      assert.ok(step, 'unexpected model turn');
      step.started.resolve();
      if (step.gate) await step.gate.promise;
      return { text: JSON.stringify({ action: step.action, amount: step.amount, rationale: '范围 {A}。\n<b>原文</b> ``` ' + `测试决策依据 #${decisions.length}` }) };
    },
  } });
  server.on('request', req => { if (req.url.startsWith('/api/history/')) historyRequests.push(req.url); });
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
  const app = await browser(t, `http://127.0.0.1:${server.address().port}/`, mobile, orderedDeck);
  const submit = selector => Promise.all([once(server, 'coach', { signal: AbortSignal.timeout(5000) }), app.click(selector)]);
  await app.assertPage('analysis');
  assert.equal(await app.evaluate(`document.querySelector('#abMode, #abPracticePanel') === null`), true);
  await app.hitPoint(app.tab('analysis'), false);
  await app.hitPoint(app.tab('arena'), false);
  return { ...app, decisions, coaches, calls, plan, submit, saves, feedback, store, rounds, inference, historyRequests };
}

const action = name => `#abActions [data-ab-action="${name}"]`;
const row = i => `document.querySelectorAll('#abCoach li')[${i}]`;
const summary = `abStage.querySelector('.ab-preflop-summary')`;
const first = /本街你先行动/;

test('范围生成与组合筛选按模型切换内置提示词，保留用户原文', options, async t => {
  const {evaluate} = await arena(t,'offline');
  const requests = await evaluate(`(async()=>{
    const out=[]; llmRequest=async opts=>{out.push(opts);return {text:opts.effort===LLM_EFFORT_SIMPLE ? '{"AA":1}' : 'AA, KK'};};
    apiKeyInput.value='test'; state.tableRange={AA:'raise'}; state.board=[];
    for(const model of ['MiniMax-M4','openai/gpt-4o']) {
      apiModelInput.value=model; await callLLM('测试原文',{gameType:'cash',position:'btn',situation:'vsOpen'}); await aiRecommendTopStrength(50);
    }
    apiSystemPromptInput.value='自定义说明'; await callLLM('原文',{gameType:'cash',position:'btn',situation:'vsOpen'});
    return out;
  })()`);
  assert.equal(requests.length,5);
  for (const r of requests.slice(0,2)) { assert.match(r.system,/你是一名专业/); assert.match(r.userPrompt,/德州扑克/); }
  for (const r of requests.slice(2,4)) assert.doesNotMatch(r.system+r.userPrompt.replace('测试原文',''),/\p{Script=Han}/u);
  assert.match(requests[2].userPrompt,/测试原文/); assert.match(requests[3].userPrompt,/ALL 1 classes/);
  assert.equal(requests[4].system,'自定义说明');
});

test('旧网页设置：未配置的默认值升级到 Astra，已配置的 MiniMax 模型和密钥保持隔离', options, async t => {
  const { evaluate, reload } = await arena(t, 'offline');
  const panel = () => evaluate('[apiProviderSelect.value, apiModelInput.value, apiKeyInput.value]');
  await evaluate(`localStorage.setItem('poker_ai_model','MiniMax-M3.1-Flash')`);
  await reload();
  assert.deepEqual(await panel(), ['openai','gpt-6.3-astra','']);
  await evaluate(`localStorage.setItem('poker_ai_model','MiniMax-M3'); localStorage.setItem('poker_ai_apikey','mini-only')`);
  await reload();
  assert.deepEqual(await panel(), ['minimax','MiniMax-M3','mini-only']);
  await evaluate(`apiProviderSelect.value='openai'; apiProviderSelect.dispatchEvent(new Event('change'))`);
  assert.deepEqual(await panel(), ['openai','gpt-6.3-astra','']);
});

test('浏览器模型日志与每次实际请求及完整回复一致，不含鉴权头', options, async t => {
  const { evaluate } = await arena(t, 'offline');
  const { logs, bodies, result } = await evaluate(`(async () => {
    const logs = [], bodies = [];
    document.getElementById('apiKeyInput').value = 'private-test-key';
    console.log = (...args) => logs.push(args);
    window.fetch = async (url, init) => {
      if (url !== 'https://api.openai.com/v1/chat/completions' || init.headers.Authorization !== 'Bearer private-test-key' || init.headers['x-api-key']) throw Error('wrong OpenAI transport');
      bodies.push(init.body);
      if (bodies.length === 1) return new Response('max_completion_tokens', { status: 400 });
      return new Response(['跟注', '合理。'].map(text => 'data: ' + JSON.stringify({
        choices: [{delta: {content: text}}]
      })).join('\\n\\n'));
    };
    const result = await llmRequest({ system: '教练', userPrompt: '分析牌局', maxTokens: 16384 });
    return { logs, bodies, result };
  })()`);
  assert.deepEqual(bodies.map(b => JSON.parse(b).max_completion_tokens), [16384, 8192]);
  assert.equal(JSON.parse(bodies[0]).model, 'gpt-6.3-astra');
  assert.deepEqual(JSON.parse(bodies[0]).messages, [{role:'system',content:'教练'},{role:'user',content:'分析牌局'}]);
  assert.deepEqual(logs.map(([, event, value]) => [event, value]), [['input', bodies[0]], ['input', bodies[1]], ['output', '跟注合理。']]);
  assert.equal(new Set(logs.map(([id]) => id)).size, 1);
  assert.equal(result.text, '跟注合理。');
  assert.doesNotMatch(JSON.stringify(logs), /private-test-key|x-api-key/);
});

test('顺序模式从随机位置开始，逐手轮过六席，切换模式后重新随机起步', options, async t => {
  const { evaluate, click, tab } = await arena(t, 'offline');
  await click(tab('arena'));
  const choose = mode => evaluate(`abUserPos.value = ${JSON.stringify(mode)}; abUserPos.dispatchEvent(new Event('change'))`);
  const seat = () => evaluate('autoBattle.seats.find(s => s.isUser).pos');
  assert.equal(await evaluate('abUserPos.value'), 'random');
  await choose('sequential');
  await evaluate('Math.random = () => 0.4');
  await click('#abStartBtn');
  assert.equal(await seat(), 'co');
  // 屏幕上从正下方顺时针走一圈：人不换座，按钮和盲注每手前进一格。
  const ring = () => evaluate(`Array.from(abStage.querySelectorAll('.battle-seat'), el => {
    const [name,pos] = el.querySelector('.seat-name').textContent.split(' · ');
    return [name,pos,el.style.left,el.style.top];
  }).sort(([a],[b]) => abNames.indexOf(a)-abNames.indexOf(b))`);
  const slots = [['50%','90%'],['11%','70%'],['11%','30%'],['50%','10%'],['89%','30%'],['89%','70%']];
  let button = 1;
  for (const pos of ['co','hj','utg','bb','sb','btn','co']) {
    if (button !== 1) await click('#abResignBtn');
    assert.equal(await seat(),pos);
    const players = await ring();
    assert.deepEqual(players.map(p=>p[0]),['你','AI 1','AI 2','AI 3','AI 4','AI 5']);
    assert.deepEqual(players.map(p=>p.slice(2)),slots);
    assert.deepEqual([0,1,2].map(offset=>players[(button+offset)%6][1]),['BTN','SB','BB']);
    button++;
  }
  await click('#abStopBtn'); await click('#abAgainBtn');
  assert.equal(await seat(), 'hj');
  await click('#abStopBtn'); await choose('btn'); await click('#abStartBtn');
  assert.equal(await seat(), 'btn');
  await click('#abStopBtn'); await choose('random'); await click('#abStartBtn');
  assert.equal(await seat(), 'co');
  await evaluate('Math.random = () => 0.95');
  await click('#abResignBtn'); assert.equal(await seat(), 'bb');
  await click('#abStopBtn'); await choose('sequential'); await click('#abStartBtn');
  assert.equal(await seat(), 'bb');
});

test('普通对战模型下拉和参数可选，已授权模型失败仍走原有回退', options, async t => {
  const {evaluate,click,tab,start,waitFor,inference,reload} = await arena(t,'error');
  await click(tab('arena')); await click('#abModelSettings summary');
  await waitFor(`Array.from(abModelChoice.options).some(o=>o.value==='test-model')`);
  await evaluate(`abModelChoice.value='test-model'; abEffort.value='high'; abMaxTokens.value='2048'; abMaxTokens.dispatchEvent(new Event('change'))`);
  await start('bb'); await waitFor(`abEngine.textContent.includes('已回退')`);
  assert.deepEqual(inference[0],{model:'test-model',effort:'high',maxOutputTokens:2048});
  assert.equal(await evaluate('abModelChoice.disabled && abEffort.disabled'),true);
  await click('#abStopBtn'); await reload(); assert.deepEqual(await evaluate('abSettings()'),{model:'test-model',effort:'high',maxOutputTokens:2048});
});

test('分对手模型：独立覆盖与继承、失败隔离、教练默认及顺序换位', options, async t => {
  const {evaluate,click,tab,waitFor,inference,reload,plan,submit,coaches,decisions} = await arena(t,'opponents');
  await click(tab('arena')); await click('#abModelSettings summary');
  await waitFor(`abModelChoice5.querySelector('option[value="MiniMax-M3"]')`);
  await evaluate(`{
    const set=(el,value)=>{el.value=value;el.dispatchEvent(new Event('change'))};
    set(abEffort,'medium'); set(abMaxTokens,'1024');
    set(abModelChoice1,'*'); set(abModelId1,'unavailable-model');
    set(abModelChoice2,'MiniMax-M3'); set(abEffort2,'high');
    set(abEffort3,'low'); set(abMaxTokens5,'2048');
  }`);
  await reload(); await click(tab('arena'));
  assert.deepEqual(await evaluate('abNames.slice(1).map((_,i)=>abSettings(i+1))'),[
    {model:'unavailable-model'},{model:'MiniMax-M3',effort:'high'},{effort:'low'},{},{maxOutputTokens:2048}]);
  await evaluate(`window.confirm=()=>true; Math.random=()=>0.95; abUserPos.value='sequential'; abUserPos.dispatchEvent(new Event('change'))`);
  for (let i=0;i<4;i++) plan('call');
  await click('#abStartBtn'); await waitFor(`abStatus.textContent.includes('轮到你行动')`);
  assert.equal(await evaluate('autoBattle.userPos'), 'bb');
  assert.equal(await evaluate('abMaxTokens5.disabled && abModelId1.disabled'),true);
  assert.match(await evaluate(`document.getElementById('abLog').innerText`),/AI 1 本手已回退本地策略/);
  const shared = {model:'gpt-6.2-sol',effort:'medium',maxOutputTokens:1024}, second = {...shared,model:'MiniMax-M3',effort:'high'};
  assert.deepEqual(inference,[second,{...shared,effort:'low'},shared,{...shared,maxOutputTokens:2048}]);
  const act = await evaluate(`abActions.querySelector('[data-ab-action="call"]:enabled') ? 'call' : 'check'`);
  await submit(`[data-ab-action="${act}"]`); coaches[0].resolve({text:'ok'});
  assert.match(decisions[0],/^你正在进行无限注德州扑克训练/);
  for (const prompt of decisions.slice(1)) { assert.match(prompt,/Game state \(BB\)/); assert.doesNotMatch(prompt,/\p{Script=Han}/u); }
  assert.match(coaches[0].prompt,/Pre-action state:/); assert.doesNotMatch(coaches[0].prompt,/\p{Script=Han}/u);
  assert.deepEqual(inference[4],shared);
  await click('#abStopBtn'); const next = plan('call',0,true);
  await click('#abAgainBtn'); await next.started.promise;
  assert.deepEqual(await evaluate('[autoBattle.userPos,autoBattle.seats[autoBattle.actorIdx].pos,autoBattle.seats[autoBattle.actorIdx].player]'),['sb','utg',2]);
  assert.deepEqual(inference.at(-1),second);
  await click('#abStopBtn'); next.gate.resolve();
});

test('GPT 翻后决策与格式重试均为英文，不包含其他座位底牌或私有复盘', options, async t => {
  const {evaluate,tab,click,start} = await arena(t,'opponents');
  await click(tab('arena')); await start('utg');
  const {prompts,hidden} = await evaluate(`(async()=>{
    const seat=autoBattle.seats.find(s=>s.pos==='hj'), prompts=[];
    autoBattle.street='flop'; autoBattle.board=['5s','Jh','Qd']; autoBattle.highBet=0;
    autoBattle.actionHistory.push({pos:'utg',street:'preflop',action:'call',amount:1,review:'PRIVATE_TEST'});
    abRequestChatGPT=async p=>{prompts.push(p);return prompts.length===1 ? 'bad format' : '{"action":"check","amount":0}'};
    await abAskAI(seat); return {prompts,hidden:autoBattle.seats.filter(s=>s!==seat).flatMap(s=>s.holeCards)};
  })()`);
  assert.equal(prompts.length,2);
  for (const p of prompts) {
    assert.doesNotMatch(p,/\p{Script=Han}|PRIVATE_TEST/u); assert.match(p,/"postflop":\{/); assert.match(p,/Legal actions:/);
    for(const card of hidden) assert.doesNotMatch(p,cardPattern(card));
  }
});

test('顺序轮次写入失败可跨刷新重试，不影响已结算余额', options, async t => {
  const {evaluate,click,tab,waitFor,store,rounds,reload} = await arena(t,'offline');
  const save = store.saveRound; store.saveRound = async () => {throw Error('test offline');};
  await click(tab('arena')); await evaluate(`abUserPos.value='sequential'; abUserPos.dispatchEvent(new Event('change')); Math.random=()=>0`);
  await click('#abStartBtn'); await waitFor(`!abRoundRetry.hidden`);
  await click('#abResignBtn'); await waitFor(`abRound.hands === 1 && abRoundSync.textContent.includes('轮次未同步')`);
  const sheet = await evaluate('abRound.stacks'); assert.equal(rounds.length,0); store.saveRound = save;
  await reload(); await click(tab('arena')); await waitFor(`abRoundSync.textContent.includes('已同步')`);
  assert.deepEqual(rounds.map(r=>r.event.kind),['start','hand']); assert.deepEqual(rounds[1].stacks,sheet);
  assert.equal(await evaluate('abRound.hands'),1);
});

test('顺序账本：分池平局后按人带入、破产不发牌、短盲全下、手间补码、停止与刷新', options, async t => {
  const {evaluate,click,waitFor,reload,tab,rounds} = await arena(t,'offline');
  await click(tab('arena'));
  await evaluate(`abUserPos.value='sequential'; abUserPos.dispatchEvent(new Event('change')); abGameType.value='6max-25bb'; Math.random=()=>0`);
  await click('#abStartBtn');
  assert.equal(await evaluate('abFund.disabled && autoBattle.userPos === "utg"'),true);
  // Put an exact four-way all-in fixture into the live table, use real side-pot settlement.
  const balances = await evaluate(`(() => {
    const scores = new Map();
    for (const s of autoBattle.seats) {
      s.totalContrib=[24.7,25,25,25,0,0][s.player]; s.stack=abBB(25-s.totalContrib); s.folded=s.player>3;
      scores.set(s.pos,[1,2,3,3,0,0][s.player]);
    }
    autoBattle.pot=99.7; abEndHand('showdown',scores); return abRound.stacks;
  })()`);
  assert.deepEqual(balances.slice(0,2),[0.3,0]); assert.equal(Math.round(10*(balances[2]+balances[3])),997);
  await click('#abAgainBtn'); assert.match(await evaluate('abStatus.textContent'),/AI 1 已无筹码/);
  await evaluate(`abFundAmount.value='7.2'`); await click('#abFund');
  assert.equal(await evaluate('abRound.stacks[1]-abRound.added[1]-abRound.initial'),-25);
  await click('#abAgainBtn');
  assert.deepEqual(await evaluate(`(() => { const s=autoBattle.seats.find(s=>s.isUser); return [s.pos,s.startStack,s.stack,s.allIn,autoBattle.capture.initial.pot,autoBattle.capture.blinds.bb,autoBattle.seats.find(s=>s.player===1).startStack]; })()`),['bb',0.3,0,true,0.8,0.3,7.2]);
  await click('#abStopBtn'); await reload(); await click(tab('arena'));
  assert.deepEqual(await evaluate('[abUserPos.value,abRound.hands,abRound.stacks[0],abRound.stacks[1],autoBattle.nextSequentialPos]'),['sequential',1,0.3,7.2,'sb']);
  await waitFor(`!abRoundEnd.disabled`);
  await evaluate('window.confirm=()=>true'); await click('#abRoundEnd');
  await waitFor(`abRoundSync.textContent.includes('已同步')`);
  assert.deepEqual(rounds.map(r=>r.event.kind),['start','hand','topup','finish']);
  await click('#abRoundsHistory summary'); await click('#abRoundsRefresh'); await waitFor(`abRoundsList.textContent.includes('已结束')`);
  assert.match(await evaluate('abRoundsList.textContent'),/你的净盈亏 -24.7 BB/);
  await click('#abStartBtn'); assert.equal(await evaluate('abRound.hands===0 && abRound.stacks.every(n=>n===25)'),true);
});

for (const configured of [false,true]) test(`模型评测：MiniMax 渠道的 DeepSeek Flash ${configured ? '覆盖' : '默认'} ID 换位并恢复`, options, async t => {
  const id = configured ? 'fixture-flash-slot' : 'DeepSeek-Flash', sent = [];
  const {evaluate,click,waitFor,tab,reload} = await arena(t,'offline',undefined,false,{
    minimaxDeepSeekFlashModel:configured ? id : '',minimaxApiKey:'fixture-key',minimaxFetch:async (url,init)=>{
      assert.equal(url,'https://api.minimax.cn/anthropic/v1/messages'); sent.push(JSON.parse(init.body));
      return Response.json({content:[{type:'text',text:JSON.stringify({action:'fold',amount:0})}]});
    },
  });
  await click(tab('benchmark'));
  await evaluate(`{
    bmPlayers.value='2'; bmPlayers.dispatchEvent(new Event('change')); bmCount.value='1'; bmCount.dispatchEvent(new Event('input'));
    for (const [i,card] of [...bmSeats.children].entries()) {
      const f=k=>card.querySelector('[data-field='+k+']');
      f('provider').value='bailian'; f('provider').dispatchEvent(new Event('change'));
      if ([...f('model').options].some(o=>o.text.startsWith('DeepSeek Flash（'))) throw Error('MiniMax 预设不应出现在百炼渠道');
      f('provider').value='minimax'; f('provider').dispatchEvent(new Event('change'));
      if (i) f('model').value='MiniMax-M3';
      else {
        const flash=[...f('model').options].filter(o=>o.text.startsWith('DeepSeek Flash（'));
        if (flash.length!==1) throw Error('MiniMax 必须有一个 Flash 入口');
        f('model').selectedIndex=flash[0].index;
      }
      f('model').dispatchEvent(new Event('change'));
      if (!i && (f('model').value !== ${JSON.stringify(id)} || f('customModel').checkVisibility() || f('effort').checkVisibility() || f('thinking').checkVisibility())) throw Error('Flash 座位配置不正确');
      f('maxTokens').value='4096';
    }
  }`);
  await click('#bmStartBtn'); await waitFor(`bmPhase === 'finished'`);
  assert.deepEqual(sent.map(b=>b.model).sort(),['MiniMax-M3',id].sort());
  assert.deepEqual(await evaluate('bmReadCheckpoint().configs.map(c=>c.model)'),[id,'MiniMax-M3']);
  await reload(); await click(tab('benchmark'));
  assert.equal(await evaluate(`bmSeats.querySelector('[data-field=model]').value`),id);
  assert.equal(await evaluate(`bmSeats.querySelector('[data-field=model]').selectedOptions[0].textContent`),`DeepSeek Flash（${id}）`);
});

test('模型评测：选择 MiniMax M3/M4 和 GPT-6.2 Sol/Terra 并完成四席轮换', options, async t => {
  const { evaluate, click, waitFor, tab, reload } = await arena(t, 'offline');
  const models = ['MiniMax-M3', 'MiniMax-M4', 'gpt-6.2-sol', 'gpt-6.2-terra'];
  await click(tab('benchmark'));
  assert.deepEqual(await evaluate(`(() => {
    const select = bmSeats.querySelector('select[data-field="provider"]');
    return select.checkVisibility() && !select.disabled && Array.from(select.options, o => o.value);
  })()`), ['chatgpt', 'minimax', 'bailian', 'openai']);
  assert.equal(await evaluate(`[...bmSeats.children].every(c => c.querySelector('[data-field=provider]').value === 'chatgpt' && c.querySelector('[data-field=model]').value === 'gpt-6.3-astra')`), true);
  const optionsFor = provider => evaluate(`(() => {
    const card = bmSeats.firstElementChild, provider = card.querySelector('[data-field="provider"]');
    provider.value = ${JSON.stringify(provider)}; provider.dispatchEvent(new Event('change'));
    const model = card.querySelector('select[data-field="model"]');
    return model.checkVisibility() && !model.disabled && Array.from(model.options, o => o.value);
  })()`);
  for (const provider of ['openai','minimax','bailian','chatgpt']) {
    const ids = await optionsFor(provider);
    assert.deepEqual(models.filter(id => ids.includes(id)), provider === 'minimax' ? models.slice(0,2) : provider === 'bailian' ? [] : models.slice(2));
  }
  await evaluate(`{
    localStorage.setItem(providerStorageKey('minimax','apikey'), 'saved-test-key');
    bmConcurrency.value='1'; bmPlayers.value = '4'; bmPlayers.dispatchEvent(new Event('change'));
    bmCount.value = '1'; bmCount.dispatchEvent(new Event('input'));
    const ids = ${JSON.stringify(models)};
    let failMiniMax = true;
    window.testRequests = []; window.testCatalog = [ids[2]];
    window.fetch = async (url, init) => {
      const reply = {action:'fold', amount:0};
      if (url === location.origin + '/api/benchmark/models') return Response.json({models:testCatalog});
      const {model,options} = JSON.parse(init.body);
      testRequests.push([model,url,options]);
      if (url === location.origin + '/api/benchmark/decision') return Response.json(reply);
      if (url === location.origin + '/api/benchmark/minimax') {
        if (failMiniMax) { failMiniMax = false; return Response.json({error:'MiniMax 上游返回 HTTP 402',retryable:false,upstreamDetail:'billing_error · 账户额度不足'}, {status:502}); }
        return Response.json(reply);
      }
      throw Error('评测请求端点错误');
    };
    [...bmSeats.children].forEach((card, i) => {
      const provider = card.querySelector('[data-field="provider"]');
      provider.value = i < 2 ? 'minimax' : 'chatgpt'; provider.dispatchEvent(new Event('change'));
      const model = card.querySelector('[data-field="model"]');
      model.value = ids[i]; model.dispatchEvent(new Event('change'));
      const setting = k => card.querySelector('[data-field="'+k+'"]');
      if (setting('maxTokens').checkVisibility() !== (i<2) || setting('thinking').checkVisibility() !== (i===0) || setting('effort').checkVisibility() !== (i===1)) throw Error('模型选项可见性错误');
      if (i < 2) {
        if (setting('maxTokens').value !== '131072') throw Error('输出预算未默认选中最高档');
        if (i === 0) { setting('maxTokens').value='32768'; setting('thinking').value='disabled'; }
        else setting('effort').value='xhigh';
        const source = card.querySelector('[data-field="source"]');
        if (source.value !== 'manual' || !source.querySelector('[value="server"]').disabled) throw Error('未配置的服务器密钥不应可选');
        const key = card.querySelector('[data-field="key"]');
        if (key.type !== 'text' || !key.checkVisibility()) throw Error('手动密钥未明文显示');
        source.value = 'saved'; source.dispatchEvent(new Event('change'));
        if (!key.checkVisibility() || !key.readOnly || key.value !== 'saved-test-key') throw Error('保存的密钥未明文显示');
        source.value = 'manual'; source.dispatchEvent(new Event('change'));
        if (key.readOnly || key.value) throw Error('切换来源后仍显示旧密钥');
        key.value = 'local-test-key';
      }
    });
  }`);
  await click('#bmModelsBtn'); await waitFor(`bmModelStatus.textContent.includes('当前套餐不提供：gpt-6.2-terra')`);
  await click('#bmStartBtn'); await waitFor(`bmError.textContent.includes('当前套餐不提供 gpt-6.2-terra')`);
  assert.deepEqual(await evaluate('testRequests'), []);
  await evaluate(`testCatalog.push('gpt-6.2-terra')`);
  await click('#bmModelsBtn'); await waitFor(`bmModelStatus.textContent.includes('已读取 2 个')`);
  await click('#bmStartBtn'); await waitFor(`bmPhase === 'paused' && bmFailureDialog.matches(':modal')`);
  const requests = await evaluate('testRequests.length');
  assert.match(await evaluate('bmFailureContext.textContent'), new RegExp(`MiniMax / MiniMax-M[34].*请求 #${requests}`));
  assert.match(await evaluate('bmFailureReason.textContent'), /HTTP 502：MiniMax 上游返回 HTTP 402/);
  assert.equal(await evaluate('bmFailureUpstream.textContent'), 'MiniMax 错误详情：billing_error · 账户额度不足');
  assert.doesNotMatch(await evaluate('bmStatus.textContent'), /billing_error/);
  assert.match(await evaluate('bmFailureHint.textContent'), /余额/);
  assert.doesNotMatch(await evaluate('bmFailureDialog.textContent'), /local-test-key|x-api-key/);
  await click('#bmFailureDialog button'); await click('#bmFailureShow');
  await waitFor(`bmFailureDialog.matches(':modal')`); await click('#bmFailureDialog button');
  assert.equal(await evaluate('testRequests.length'),requests);
  await click('#bmResumeBtn'); await waitFor(`bmPhase === 'finished'`);
  assert.equal(await evaluate('bmFailureShow.hidden && !bmFailureDialog.open'),true);
  assert.deepEqual(await evaluate('bmRun.scores.map(s => s.hands)'), [4,4,4,4]);
  const selectedOptions = [{max_tokens:32768,thinking:'disabled'},{max_tokens:131072,effort:'xhigh'},null,null];
  assert.deepEqual(await evaluate('bmReadCheckpoint().configs.map(c=>c.options ?? null)'),selectedOptions);
  for (const [model,,options] of await evaluate('testRequests')) assert.deepEqual(options,selectedOptions[models.indexOf(model)]);
  assert.deepEqual(await evaluate(`Array.from(new Set(testRequests.map(([id,url]) => id + ' ' + url.replace(location.origin,'')))).sort()`),
    models.map((id,i) => id + ' ' + (i < 2 ? '/api/benchmark/minimax' : '/api/benchmark/decision')).sort());
  await reload(); await click(tab('benchmark'));
  assert.deepEqual(await evaluate(`(() => {
    const f=(i,k)=>bmSeats.children[i].querySelector('[data-field="'+k+'"]');
    const restored=[f(0,'thinking').value,f(0,'maxTokens').value,f(1,'effort').value];
    f(0,'model').value='MiniMax-M3.1-Flash'; f(0,'model').dispatchEvent(new Event('change'));
    return [...restored,f(0,'effort').value,f(0,'effort').checkVisibility(),f(0,'thinking').checkVisibility()];
  })()`),['disabled','32768','xhigh','low',true,false]);
});

test('评测：MiniMax 格式 502 只重试当前行动，其他轮换继续，暂停可取消等待', options, async t => {
  const {evaluate,click,tab,waitFor} = await arena(t,'offline');
  await click(tab('benchmark'));
  await evaluate(`{
    window.seatsForRetry=[0,1].map(i=>({name:'选手'+i,provider:'minimax',model:'MiniMax-M4',endpoint:LLM_PROVIDERS.minimax.defaultBase,key:'mock'}));
    const real=window.fetch; window.payloads=[]; window.failNext=true;
    window.fetch=async (url,init)=>{
      if (!String(url).endsWith('/api/benchmark/minimax')) return real(url,init);
      payloads.push(init.body);
      if(failNext){failNext=false;return Response.json({error:'MiniMax 决策格式无效：缺少必填字段 amount'},{status:502});}
      return Response.json({action:'fold',amount:0});
    };
    void bmStart(seatsForRetry,1,2);
  }`);
  await waitFor(`bmProgress.textContent.includes('秒后自动重试 1/3') && bmLiveScores(bmRun)[0].hands===1`);
  assert.equal(await evaluate('bmFailureDialog.open'),false);
  await waitFor(`bmPhase==='finished'`);
  assert.deepEqual(await evaluate('[bmRun.requests,bmRun.scores.map(s=>s.hands),payloads[0]===payloads[2]]'),[3,[2,2],true]);
  assert.deepEqual(await evaluate('bmRun.recent.map(a=>[a.decisionBy.request,a.decisionBy.retries])'),[[3,1],[2,0]]);
  await evaluate(`failNext=true;void bmStart(seatsForRetry,1,1);`);
  await waitFor(`bmProgress.textContent.includes('秒后自动重试')`);
  await click('#bmPauseBtn'); await waitFor(`bmPhase==='paused' && !bmController`);
  await evaluate('new Promise(r=>setTimeout(r,1100))');
  assert.deepEqual(await evaluate('[payloads.length,bmRun.requests,bmFailureDialog.open]'),[4,1,false]);
});

test('数据库复盘：按街揭示公共牌，查看未结算快照不会触发评测请求', options, async t => {
  const {evaluate,click,tab,waitFor,store,reload} = await arena(t,'offline');
  const runId = '00000000-0000-4000-8000-000000000001';
  const h = {block:1,rotation:1,board:['Ah','5c','6s','Kd'],seats:[{participant:0,pos:'sb',holeCards:['9s','8s'],contributed:2,net:null},
    {participant:1,pos:'bb',holeCards:['Qd','Qc'],contributed:2,net:null}],actions:[{street:'preflop',pos:'sb',action:'call',amount:0.5,requestedAmount:0},
    {street:'flop',pos:'bb',action:'check',amount:0,requestedAmount:0,rationale:'观察对手行动。'}]};
  Object.assign(store,{saveBenchmarkRecord:assert.fail,listBenchmarkRuns:async()=>({rows:[{runId,startedAt:'2026-12-12T06:00:00Z',config:{count:1,players:['模型甲','模型乙'].map(name=>({name,model:'test',provider:'openai'}))},settled:0,lastStatus:'paused'}]}),
    listBenchmarkHands:async()=>({rows:[],pending:[{...h,actionCount:2,seq:1}]}),getBenchmarkHand:async()=>h});
  await reload(); await click(tab('benchmark')); await click('#bmHistoryLoad'); await waitFor('bmHistoryRuns.querySelector("li button")');
  await click('#bmHistoryRuns li button'); await waitFor('bmHistoryHands.querySelector("li button")');
  await click('#bmHistoryHands li button'); await waitFor('!bmHistoryDetail.hidden');
  const boardSize = () => evaluate('bmHistoryDetail.querySelectorAll(".ab-replay-center .ab-replay-card").length');
  assert.match(await evaluate('bmHistoryDetail.querySelector(".bm-review-note").innerText'),/请求模型：openai \/ test（按本手座位配置）/);
  assert.match(await evaluate('bmHistoryDetail.querySelector(".bm-street-list button").innerText'),/本步后手深度未记录/);
  assert.match(await evaluate('bmHistoryDetail.querySelector(".bm-review-note").innerText'),/本步后手深度未记录/);
  assert.equal(await boardSize(),0);
  await click('#bmHistoryDetail .bm-street-list li:nth-child(2) button');
  assert.equal(await boardSize(),3); assert.match(await evaluate('bmHistoryDetail.querySelector(".bm-review-note").innerText'),/观察对手行动/);
  await click('#bmHistoryDetail .bm-controls button:last-child'); assert.equal(await boardSize(),4);
  assert.match(await evaluate('bmHistoryDetail.querySelector("tbody").innerText'),/未结算/);
  assert.doesNotMatch(await evaluate('bmHistoryHands.innerText + bmHistoryDetail.innerText'),/作废/);
  assert.equal(await evaluate('bmPhase'), 'idle');
});

test('数据库复盘：只给作废副号的归档手牌加上不计分提示', options, async t => {
  const {evaluate,click,tab,waitFor,store,reload} = await arena(t,'offline');
  const runId = '00000000-0000-4000-8000-000000000001';
  const players = ['甲','乙'].map(name=>({name,model:'test',provider:'openai'}));
  const h = {block:1,rotation:1,board:[],actions:[],seats:['sb','bb'].map((pos,participant) =>
    ({participant,pos,holeCards:participant ? ['Qd','Qc'] : ['9s','8s'],contributed:participant ? 1 : 0.5,net:participant ? 0.5 : -0.5}))};
  Object.assign(store,{saveBenchmarkRecord:assert.fail,listBenchmarkRuns:async()=>({rows:[{runId,startedAt:'2026-12-12T06:00:00Z',
    config:{count:3,players},settled:2,lastStatus:'stopped',discarded:[1,2]}]}),
    listBenchmarkHands:async()=>({rows:[{block:1,seq:1},{block:3,seq:5}].map(row=>({...row,rotation:1,board:[],actionCount:0}))}),
    getBenchmarkHand:async()=>h});
  await reload(); await click(tab('benchmark')); await click('#bmHistoryLoad'); await waitFor('bmHistoryRuns.querySelector("li button")');
  await click('#bmHistoryRuns li button'); await waitFor('bmHistoryHands.querySelector("li button")');
  assert.match(await evaluate('bmHistoryHands.innerText'),/第 1、2 副/);
  const labels = await evaluate('[...bmHistoryHands.querySelectorAll("li button")].map(b=>b.innerText)');
  assert.match(labels[0],/仅供查阅，不计分/); assert.doesNotMatch(labels[1],/作废|不计分/);
  await click('#bmHistoryHands li button'); await waitFor('!bmHistoryDetail.hidden');
  assert.match(await evaluate('bmHistoryDetail.querySelector("header").innerText'),/仅供查阅，不计分/);
});

test('并发评测：乱序归档、暂停恢复、按请求定位失败并从数据库查看逐手依据', options, async t => {
  const {evaluate, click, waitFor, reload, tab, store} = await arena(t,'offline');
  const records = [];
  Object.assign(store, {
    async saveBenchmarkRecord(r) { records.push(r); },
    async listBenchmarkRuns() {
      const r = records[0]; return {hasMore:false, rows:[{runId:r.runId, startedAt:r.at, config:r.detail,
        lastStatus:'completed', scores:records.at(-1).detail.scores, settled:3}]};
    },
    async listBenchmarkHands(id) { return {hasMore:false,rows:records.filter(r=>r.runId===id && r.kind==='hand')
      .sort((a,b)=>a.seq-b.seq).map(({seq,detail:h})=>({seq,block:h.block,rotation:h.rotation,board:h.board,actionCount:h.actions.length}))}; },
    async getBenchmarkHand(id,seq) { return records.find(r=>r.runId===id && r.kind==='hand' && r.seq===seq)?.detail; },
  });
  await reload(); await click(tab('benchmark'));
  assert.equal(await evaluate('bmConcurrency.value'),'2');
  await evaluate(`{
    window.calls=[]; window.fold={action:'fold',amount:0,rationale:'价格不合适 <b>弃牌</b>'};
    bmRequest=(cfg,obs,signal)=>new Promise((resolve,reject)=>{
      calls.push({resolve,reject,obs,signal}); signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    void bmStart([0,1,2].map(i=>({name:'参赛'+i,provider:'openai',model:'model-'+i,endpoint:location.origin+'/mock'})),1);
  }`);
  await waitFor('calls.length===2');
  await evaluate(`calls[1].resolve(fold)`); await waitFor('calls.length===3');
  assert.equal(await evaluate('calls[2].obs.history.length'),1);
  assert.doesNotMatch(await evaluate('JSON.stringify(calls[2].obs)'),/rationale|弃牌|decisionBy|model-|参赛/);
  await evaluate(`calls[2].resolve(fold)`); await waitFor('calls.length===4');
  assert.deepEqual(await evaluate('[bmRun.partial[1].length,bmLiveScores(bmRun)[0].hands,bmRun.scores[0].hands]'),[3,1,0]);
  await evaluate(`calls[0].resolve(fold)`); await waitFor('calls.length===5');
  await evaluate(`calls[3].reject(Error('认证失败'))`);
  await waitFor(`bmPhase==='paused' && bmFailureDialog.open`);
  assert.match(await evaluate('bmFailureContext.textContent'),/请求 #4 · 第 1 副 · 轮换 3/);
  assert.equal(await evaluate('calls[4].signal.aborted'),true);
  assert.deepEqual(records.map(r=>[r.kind,r.seq]),[['start',0],['hand',2],['pause',5]]);
  assert.deepEqual(records.at(-1).detail.current[1].initial,{stacks:{btn:100,sb:99.5,bb:99},pot:1.5});
  assert.ok(records.at(-1).detail.current.every(h => h.seats.every(s => s.startStack === 100 && s.endStack === null)));
  assert.deepEqual(records.at(-1).detail.current.map(h=>[h.rotation,h.actions.length]),[[1,1],[3,0]]);
  await reload(); await click(tab('benchmark'));
  assert.equal(await evaluate('bmConcurrency.value'),'2');
  await evaluate(`{
    bmConcurrency.value='1'; window.depths=[];
    bmRequest=async (cfg,obs)=>{depths.push(obs.history.length);return {action:'fold',amount:0};};
    bmSeats.querySelectorAll('fieldset').forEach(row=>{const source=row.querySelector('[data-field="source"]');source.value='none';source.dispatchEvent(new Event('change'));});
  }`);
  await click('#bmResumeBtn'); await waitFor(`bmPhase==='finished'`);
  assert.deepEqual(await evaluate('depths'),[1,0,1]);
  assert.deepEqual(await evaluate('bmRun.scores.map(s=>s.hands)'),[3,3,3]);
  assert.deepEqual(records.filter(r=>r.kind==='hand').map(r=>r.seq),[2,1,3]);
  const first = records.find(r=>r.kind==='hand' && r.seq===1).detail.actions[0];
  for (const h of records.filter(r=>r.kind==='hand').map(r=>r.detail).concat(records.find(r=>r.kind==='pause').detail.current)) {
    for (const a of h.actions) {
      const i = h.seats.find(s=>s.pos===a.pos).participant;
      assert.deepEqual([a.decisionBy.participant,a.decisionBy.name,a.decisionBy.provider,a.decisionBy.model],[i,'参赛'+i,'openai','model-'+i]);
    }
  }
  assert.deepEqual(first,records.find(r=>r.kind==='pause').detail.current[0].actions[0]);
  assert.equal(first.decisionBy.request,1);
  await click('#bmRecent summary');
  assert.match(await evaluate('bmRecentRows.innerText'), /openai \/ model-\d/);
  assert.match(await evaluate('bmRecentRows.innerText'), /价格不合适 <b>弃牌<\/b>/);
  await click('#bmHistoryLoad'); await waitFor(`bmHistoryRuns.querySelector('button')`);
  await click('#bmHistoryRuns button'); await waitFor(`bmHistoryHands.querySelector('li button')`);
  await click('#bmHistoryHands li button'); await waitFor(`bmHistoryDetail.querySelector('ol')`);
  assert.ok((await evaluate('bmHistoryDetail.querySelector(".bm-review-note").innerText')).includes('请求模型：openai / '+first.decisionBy.model));
  assert.match(await evaluate('bmHistoryDetail.querySelector(".bm-street-list button").innerText'),/后手 100 → 100 BB/);
  assert.ok((await evaluate('bmHistoryDetail.querySelector(".bm-street-list button").innerText')).includes(first.decisionBy.model));
  assert.match(await evaluate('bmHistoryDetail.innerText'),/行动前后手 100 BB → 行动后 100 BB · 本次投入 0 BB · 底池 1.5 BB → 1.5 BB/);
  assert.match(await evaluate('bmHistoryDetail.innerText'),/价格不合适 <b>弃牌<\/b>/);
  await click('#bmHistoryDetail .bm-street-list button:nth-of-type(2)');
  assert.equal(await evaluate('bmHistoryDetail.querySelector(".bm-review-note p").textContent'),'未记录');
  await click('#bmHistoryDetail .bm-controls button:last-child');
  assert.equal(await evaluate('bmHistoryDetail.querySelectorAll(".bm-review-note tbody tr").length'),3);
  assert.equal(await evaluate('document.scrollingElement.scrollWidth<=innerWidth'),true);
  assert.equal(await evaluate('bmHistoryDetail.querySelector("b")'),null);
  assert.equal(await evaluate('bmRun.requests'),8);
});

test('模型评测：同牌轮换、只计完整轮、按行动恢复且不污染普通牌桌', options, async t => {
  const { evaluate, click, waitFor, tab, assertPage, reload, start, hero, saves, store } = await arena(t, 'offline');
  const records = [];
  let failFinish = false;
  store.saveBenchmarkRecord = async row => {
    if (failFinish && row.kind === 'finish') throw Error('test outage');
    records.push(row);
  };
  await reload();
  await click(tab('arena')); await start('utg'); await hero('preflop','call');
  const id = await evaluate('autoBattle.capture.handId');
  await click(tab('benchmark')); await assertPage('benchmark');
  assert.equal(await evaluate('bmCount.value'), '100');
  const configure = async n => evaluate(`{
    bmConcurrency.value='1'; bmPlayers.value='${n}'; bmPlayers.dispatchEvent(new Event('change',{bubbles:true}));
    bmCount.value='1'; bmCount.dispatchEvent(new Event('input',{bubbles:true}));
    [...bmSeats.querySelectorAll('fieldset')].forEach((row,i) => {
      const field = k => row.querySelector('[data-field="'+k+'"]');
      field('provider').value='openai'; field('provider').dispatchEvent(new Event('change',{bubbles:true}));
      field('model').value=''; field('model').dispatchEvent(new Event('change'));
      field('source').value='manual'; field('source').dispatchEvent(new Event('change',{bubbles:true}));
      for(const [k,v] of Object.entries({endpoint:location.origin+'/mock-completions', customModel:'model-'+i, name:'选手'+i,key:'test-key-'+i})) {
        field(k).value=v; field(k).dispatchEvent(new Event('input',{bubbles:true}));
      }
    }); window.confirm=()=>true;
  }`);
  const transport = at => evaluate(`{
    window.bmCalls=[]; window.bmLogs=[]; window.waits=[]; bmWaitForRetry=async ms=>{waits.push(ms);}; const real=window.fetch;
    console.log = console.warn = (...args) => bmLogs.push(args);
    window.fetch=async (url,init) => {
      if(!String(url).endsWith('/mock-completions')) return real(url,init);
      const payload=JSON.parse(init.body); bmCalls.push(payload);
      if(init.headers.Authorization!=='Bearer test-key-'+payload.model.split('-').at(-1)) throw Error('wrong participant credential');
      if(${at}>0 && bmCalls.length>=${at} && bmCalls.length<${at}+4) return new Response('{}',{status:429});
      return new Response(JSON.stringify({choices:[{message:{content:'{"action":"fold","amount":0}'}}]}),{headers:{'Content-Type':'application/json'}});
    };
  }`);
  await configure(3); await transport(4); await click('#bmStartBtn');
  await waitFor(`bmPhase==='paused' && bmRun.requests===7 && bmFailureDialog.open`);
  assert.deepEqual(await evaluate('waits'),[1000,2000,4000]);
  assert.match(await evaluate('bmFailureHint.textContent'), /已自动重试 3 次/);
  assert.equal(await evaluate('new Set(bmCalls.slice(3).map(body=>JSON.stringify(body))).size'),1);
  assert.match(await evaluate('bmFailureReason.textContent'), /HTTP 429/);
  await click('#bmFailureDialog button');
  assert.deepEqual(await evaluate('[bmRun.block,bmRun.partial.filter(Boolean).length,bmRun.scores.map(s=>s.hands),bmRun.inProgress[1].length]'), [0,1,[0,0,0],1]);
  const live = () => evaluate(`Array.from(bmLiveRows.rows, tr => [tr.cells[0].firstChild.textContent, Number(tr.cells[1].textContent), Number(tr.cells[2].textContent)])`);
  const firstHand = await evaluate(`bmRun.partial[0].slice().sort((a,b) => a.participant-b.participant).map(s => ['选手'+s.participant,1,s.net])`);
  assert.deepEqual(await live(), firstHand);
  assert.equal(await evaluate('bmLive.checkVisibility() && !bmReport.checkVisibility()'), true);
  assert.deepEqual(records.map(r => r.kind), ['start','hand','pause']);
  assert.deepEqual(records[0].detail.players.map(p => p.model), ['model-0','model-1','model-2']);
  assert.equal(records[1].detail.seats.every(s => s.holeCards.length === 2 && Number.isFinite(s.net)), true);
  assert.deepEqual(records[1].detail.actions.map(a => a.action), ['fold','fold']);
  assert.equal(records[2].detail.current.actions.length, 1);
  const rejected = await evaluate('bmCalls[3]');
  const logs = await evaluate('bmLogs');
  assert.deepEqual(logs.map(([,event]) => event), ['input','output','input','output','input','output','input','error','input','error','input','error','input','error']);
  assert.match(logs.at(-1)[0], /评测 #7 .*自动重试 3\/3/);
  assert.equal(logs[6][0], logs[7][0]);
  assert.ok(logs[6][0].includes(`评测 #4 · 第 1 副 / 轮换 2 · openai/${rejected.model}`));
  assert.equal(logs[6][2], rejected.messages.at(-1).content);
  assert.deepEqual(JSON.parse(logs[1][2]), {action:'fold', amount:0});
  assert.match(logs[7][2], /429/);
  assert.doesNotMatch(JSON.stringify(logs), /test-key-|Authorization|mock-completions/);
  assert.equal(await evaluate('JSON.stringify(localStorage).includes("test-key-")'), false);
  await click(tab('arena')); assert.equal(await evaluate('autoBattle.capture.handId'),id);
  assert.equal(saves.length,0);
  // The same accepted actions and scores also resume from a pre-concurrency checkpoint.
  await evaluate(`{const old=bmReadCheckpoint(); old.rotation=1; old.actions=old.inProgress[1]; delete old.inProgress; delete old.concurrency; localStorage.setItem(bmCheckpointKey,JSON.stringify(old));}`);
  await reload(); await click(tab('benchmark')); await waitFor(`bmPhase==='paused'`);
  assert.deepEqual(await live(), firstHand);
  await evaluate(`bmSeats.querySelectorAll('fieldset').forEach((row,i)=>{const s=row.querySelector('[data-field="source"]');s.value='manual';s.dispatchEvent(new Event('change'));row.querySelector('[data-field="key"]').value='test-key-'+i;})`);
  await transport(0); await click('#bmResumeBtn'); await waitFor(`bmPhase==='finished'`);
  assert.deepEqual(records.map(r => [r.kind,r.seq]), [['start',0],['hand',1],['pause',7],['hand',2],['hand',3],['finish',0]]);
  assert.equal(new Set(records.map(r => r.runId)).size, 1);
  assert.doesNotMatch(JSON.stringify(records), /test-key-|mock-completions|Authorization/);
  assert.deepEqual(await evaluate('bmCalls[0]'),rejected);
  assert.deepEqual(await live(), [['选手0',3,0],['选手1',3,0],['选手2',3,0]]);
  assert.deepEqual(await evaluate('bmRun.scores.map(s=>[s.hands,s.net,Object.keys(s.positions).length])'),[[3,0,3],[3,0,3],[3,0,3]]);
  assert.equal(await evaluate('bmRows.rows.length'),3);
  assert.equal(await evaluate('document.scrollingElement.scrollWidth <= 390'),true);
  await configure(2); await evaluate(`window.confirm=()=>true; window.bmRequest=async () => new Promise(resolve=>window.releaseBenchmark=resolve)`);
  await click('#bmStartBtn'); await waitFor(`bmPhase==='running'`);
  await click('#bmPauseBtn'); await evaluate(`releaseBenchmark({action:'fold',amount:0})`); await waitFor(`bmPhase==='paused'`);
  assert.equal(await evaluate('bmLogs.at(-1)[1]'), 'cancelled');
  assert.deepEqual(await evaluate('[bmRun.partial.length,bmRun.inProgress[0].length]'),[0,0]);
  await click('#bmFinishBtn'); await waitFor(`bmPhase==='finished'`);
  assert.equal(await evaluate('bmRun.scores.every(s=>s.hands===0)'),true);
  await waitFor(`bmArchiveStatus.textContent.includes('已写入') && !bmRun.outbox.length`);
  assert.equal(records.at(-1).detail.status, 'stopped');
  failFinish = true;
  await evaluate(`window.bmRequest=async (config,obs) => config.model==='model-0' ? {action:'fold',amount:0} : {action:'raise',amount:3}`);
  await click('#bmStartBtn'); await waitFor(`bmPhase==='finished' && bmRun.block===1`);
  assert.deepEqual(await evaluate('bmRun.scores.map(s=>[s.hands,s.net])'),[[2,-1.5],[2,1.5]]);
  assert.match(await evaluate('bmRows.rows[0].innerText'),/选手1/);
  await reload(); await click(tab('benchmark')); await waitFor('bmArchiveRetry.checkVisibility()');
  failFinish = false;
  const beforeRetry = await evaluate('bmRun.requests');
  await click('#bmArchiveRetry'); await waitFor(`!bmRun.outbox.length && !bmArchiveRetry.checkVisibility()`);
  assert.equal(await evaluate('bmRun.requests'), beforeRetry);
  assert.deepEqual(records.at(-1).detail.scores.map(s => [s.hands,s.net,s.bb100]), [[2,-1.5,-75],[2,1.5,75]]);
});

test('实战按同一副牌轮流发牌，保存的位置范围不影响底牌', options, async t => {
  const { evaluate, click, tab, start, hero } = await arena(t, 'offline');
  await click(tab('arena'));
  await evaluate(`_savePresetToLS('utg', 'AA')`);
  assert.equal(await evaluate('abGameType.value'), '6max-100bb');
  await evaluate(`abGameType.value = '6max-200bb'`);
  await start('utg'); await hero('preflop','call');
  assert.deepEqual(await evaluate('[autoBattle.pot, ...autoBattle.seats.map(s => s.stack)]'), [1.5,200,200,200,200,199.5,199]);
  assert.match(await evaluate('abStage.textContent'), /6人 200BB/);
  assert.equal(await evaluate(`abActions.querySelector('[data-ab-size]').lastElementChild.value`), '200');
  assert.deepEqual(await evaluate(`[abHoleCardsToKey(autoBattle.seats.find(s => s.isUser).holeCards), new Set([...autoBattle.deck, ...autoBattle.seats.flatMap(s => s.holeCards)]).size]`), ['KK',52]);
});

test('快捷加注：倍数以本街最高注为基准，微调保留到确认且不越过合法边界', options, async t => {
  const { evaluate, waitFor, click, tab, start, hero, plan, submit, history } = await arena(t, 'model', deck, true);
  await click(tab('arena')); await click('#abLogin'); await waitFor('abLogin.hidden');
  plan('raise', 3);
  await start('hj'); await hero('preflop', 'call');
  const btn = attr => `#abActions [data-ab-${attr}]`;
  const disabled = attr => evaluate(`document.querySelector('${btn(attr)}').disabled`);
  const confirmText = () => evaluate(`document.querySelector('${btn('confirm')}').textContent`);
  assert.ok(await disabled('action="check"'));
  for (const m of [2, 3, 4]) {
    await click(btn(`multiple="${m}"`));
    assert.equal(await confirmText(), `确认加注到 ${(3 * m).toFixed(1)} BB`);
  }
  const selectSize = v => evaluate(`{ const s = document.querySelector('${btn('size')}'); s.value = '${v}'; s.dispatchEvent(new Event('change')); }`);
  await selectSize(100); assert.ok(await disabled('up'));
  await click(btn('down')); assert.equal(await confirmText(), '确认加注到 99.9 BB');
  await selectSize(5); assert.ok(await disabled('down'));
  await click(btn('multiple="2"')); await click(btn('up')); await click(btn('up')); await click(btn('down'));
  await evaluate('abUpdateUI()');
  assert.equal(await confirmText(), '确认加注到 6.3 BB');
  assert.equal((await history()).length, 1);
  assert.ok(await evaluate('document.scrollingElement.scrollWidth <= 390'));
  plan('fold', 0, true);
  await submit(btn('confirm'));
  assert.deepEqual((await history()).at(-1), ['preflop','hj','raise',6.3]);
});

for (const mobile of [false, true]) test(`${mobile ? '手机' : '桌面'}行动时钟紧贴行动座位右侧，换人归零且不打断下注输入`, options, async t => {
  const { evaluate, waitFor, click, tab, start, hero, plan } = await arena(t, 'model', deck, mobile);
  await click(tab('arena')); await click('#abLogin'); await waitFor('abLogin.hidden');
  await start('utg'); await hero('preflop','call');
  const timer = `abStage.querySelector('.acting [role="timer"]')`, clock = `${timer}.querySelector('.clock-seconds')`;
  const attachedTo = pos => evaluate(`(() => {
    const badge = ${timer}, seat = badge.closest('.battle-seat');
    const b = badge.getBoundingClientRect(), s = seat.getBoundingClientRect();
    return seat.querySelector('.seat-name').textContent === '${pos}' && badge.checkVisibility() &&
      b.left >= s.right && b.left - s.right <= 8 && Math.abs(b.top+b.bottom-s.top-s.bottom) <= 2 && b.right <= innerWidth;
  })()`);
  assert.match(await evaluate(`${timer}.textContent`), /⏰\s*0 秒/);
  assert.ok(await attachedTo('UTG'));
  await evaluate(`{ const s = abActions.querySelector('select'); s.selectedIndex = 1; s.dispatchEvent(new Event('change')); s.focus(); }`);
  await waitFor(`parseInt(${clock}.textContent) >= 1`);
  assert.equal(await evaluate(`document.activeElement === abActions.querySelector('select') && !abActions.querySelector('[data-ab-confirm]').disabled`), true);
  assert.ok(await evaluate(`abRenderScenarioInStage(); parseInt(${clock}.textContent) >= 1`));
  const hj = plan('fold', 0, true);
  await click(action('call'));
  assert.ok(await attachedTo('HJ'));
  assert.equal(await evaluate(`${clock}.textContent`), '0 秒');
  await hj.started.promise;
  await waitFor(`parseInt(${clock}.textContent) >= 1`);
  assert.equal(await evaluate(`arenaPage.querySelectorAll('[role="timer"]').length`), 1);
  await click(tab('analysis'));
  assert.equal(await evaluate(`${timer}.checkVisibility()`), false);
  await click(tab('arena'));
  assert.ok(await evaluate(`${timer}.checkVisibility() && parseInt(${clock}.textContent) >= 1`));
  await click('#abStopBtn');
  assert.equal(await evaluate(timer), null);
  hj.gate.resolve();
});

async function openReplay({ click, evaluate, waitFor }, expected = /BTN.*盈亏.*-11 BB/) {
  if (!await evaluate('abSavedHistory.open')) await click('#abSavedHistory > summary');
  else await click('#abHistoryRefresh');
  await waitFor(`abHistoryList.querySelector('button')`);
  const entries = await evaluate(`[...abHistoryList.querySelectorAll('button')].map(el => el.innerText)`);
  assert.equal(entries.length, 1); assert.match(entries[0], expected);
  await click('#abHistoryList button');
  await waitFor('abHistoryReplay.checkVisibility() && abReplayPrev.disabled');
}

// Compare the read-only replay to the hand actually played, not to a pre-seeded capture.
async function walkReplay(app, actions, comments) {
  const { evaluate, click } = app;
  let pot = 1.5, decision = 0, coach = 0;
  const stacks = { utg:100, hj:100, co:100, btn:100, sb:99.5, bb:99 }, contributed = { sb:0.5, bb:1 };
  for (let step = 0; step <= actions.length; step++) {
    const [street, pos, act, amount] = actions[step - 1] || ['preflop'];
    const priorStack = stacks[pos], priorPot = pot;
    if (step) {
      await click('#abReplayNext');
      if (step > 1 && actions[step - 2][0] !== street) for (const p in contributed) contributed[p] = 0;
      const paid = act === 'call' ? amount : ['bet','raise','allin'].includes(act) ? amount - (contributed[pos] || 0) : 0;
      contributed[pos] = (contributed[pos] || 0) + paid;
      stacks[pos] -= paid; pot += paid;
    }
    const ui = await evaluate(`({ title:abReplayStep.innerText, all:abHistoryReplay.innerText, action:abReplayAction.innerText,
      feedback:abReplayFeedback.innerText, board:abReplayBoard.innerText, pot:abReplayPot.innerText, summary:abReplaySummary.innerText,
      seats:[...abReplaySeats.children].map(el => el.innerText) })`);
    assert.ok(ui.title.startsWith(`${step} / ${actions.length + 1}`), ui.title);
    assert.match(ui.pot, new RegExp(`：${pot} BB$`));
    assert.equal(ui.summary, '');
    assert.equal(ui.seats.length, 6);
    assert.equal(await evaluate('abHistoryBrowse.checkVisibility()'), true, 'hand picker stays alongside the replay');
    assert.equal(await evaluate('abReplayStreets.querySelectorAll("section").length'), 4, 'one column per betting street');
    for (const [p, stack] of Object.entries(stacks)) assert.ok(ui.seats.some(s => s.startsWith(p.toUpperCase()) && s.includes(`· ${stack} BB`)), `${p}: ${stack} at step ${step}`);
    const count = { preflop:0, flop:3, turn:4, river:5 }[street];
    for (const c of board.slice(0, count)) assert.match(ui.board, cardPattern(c));
    for (const c of holes.btn) assert.match(ui.seats.join(' '), cardPattern(c));
    for (const c of [...board.slice(count), ...Object.entries(holes).filter(([p]) => p !== 'btn').flatMap(([,cs]) => cs)]) assert.doesNotMatch(ui.all, cardPattern(c));
    if (!step) { assert.match(ui.action, /盲注/); continue; }
    assert.equal(await evaluate('abReplayStreets.querySelector("[aria-current=step] small").innerText'),`后手 ${priorStack} → ${stacks[pos]} BB`);
    assert.ok(ui.action.includes(`行动前后手 ${priorStack} BB → 行动后 ${stacks[pos]} BB`), ui.action);
    assert.ok(ui.action.includes(`底池 ${priorPot} BB → ${pot} BB`), ui.action);
    assert.ok(ui.action.includes(pos.toUpperCase()) && ui.action.includes(act) && ui.action.includes(`${amount} BB`), ui.action);
    if (pos === 'btn') {
      const comment = comments[coach++];
      if (comment) { assert.ok(ui.feedback.includes(comment), ui.feedback); assert.match(ui.feedback, /测试点评依据/); }
      else assert.match(ui.feedback, /暂无/);
    } else {
      assert.match(ui.feedback, /可能透露底牌/);
      await click('#abReplayFeedback summary');
      assert.ok((await evaluate('abReplayFeedback.innerText')).endsWith(`测试决策依据 #${++decision}`));
    }
  }
  await click('#abReplayNext');
  assert.equal(await evaluate('abReplayNext.disabled'), true);
  assert.match(await evaluate('abReplaySummary.innerText'), /UTG.*28\.5 BB.*盈亏.*-11 BB/);
  for (const c of board) assert.match(await evaluate('abReplayBoard.innerText'), cardPattern(c));
  const seats = await evaluate('abReplaySeats.innerText');
  for (const c of Object.values(holes).flat()) assert.match(seats, cardPattern(c));
  assert.match(seats, /UTG · 117\.5 BB/);
}

test('工具箱独立于范围分析：键盘切换工作区保留工具选择和输入', options, async t => {
  const { evaluate, click, tab, arrow, assertPage } = await arena(t, 'offline');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.page-tabs [role="tab"]'), t => t.id)`),
    ['analysisTab', 'toolsTab', 'arenaTab', 'statsTab', 'benchmarkTab', 'exerciseTab']);
  assert.equal(await evaluate(`document.querySelectorAll('.tools-section').length`), 1);
  assert.equal(await evaluate(`analysisPage.nextElementSibling === toolsPage && toolsPage.contains(document.querySelector('.tools-section'))`), true);
  assert.equal(await evaluate(`document.querySelectorAll('#toolsPage .tools-tabs [data-tool]').length`), 17);
  await click(tab('analysis'));
  await arrow('ArrowRight'); await assertPage('tools', true);
  await click('.tools-tabs [data-tool="potodds"]');
  await evaluate(`poPot.value = '180'; poPot.dispatchEvent(new Event('input', { bubbles: true }))`);
  await click(tab('tools'));
  await arrow('ArrowRight'); await assertPage('arena', true);
  await arrow('Home'); await assertPage('analysis', true);
  await arrow('End'); await assertPage('exercise', true);
  await arrow('ArrowRight'); await assertPage('analysis', true);
  await arrow('ArrowRight'); await assertPage('tools', true);
  assert.equal(await evaluate(`poPot.checkVisibility() && document.querySelector('.tools-tabs .active').dataset.tool === 'potodds' && poPot.value === '180'`), true);
  await arrow('ArrowLeft'); await assertPage('analysis', true);
});

test('完整六人桌：逐轮发牌、真实下注线、跨街行动摘要、独立点评及持久化复盘', options, async t => {
  const app = await arena(t, 'model');
  const { evaluate, waitFor, click, tab, assertPage, start, history, score, hero, decisions, coaches, calls, plan, submit, saves, historyRequests } = app;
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
  const firstReason = '#abLog [aria-controls="abDecisionReason-1"]';
  assert.equal(await evaluate(`document.querySelectorAll('#abLog .reason-toggle').length`), 3);
  assert.equal(await evaluate(`document.getElementById('abDecisionReason-1').hidden`), true);
  await click(firstReason);
  const rationale = index => `范围 {A}。\n<b>原文</b> \`\`\` 测试决策依据 #${index}`;
  assert.equal(await evaluate(`document.getElementById('abDecisionReason-1').innerText`), rationale(1));
  assert.equal(app.feedback.find(f => f.kind === 'decision' && f.seq === 1).rationale, rationale(1));
  assert.equal(await evaluate(`document.getElementById('abDecisionReason-2').hidden`), true);
  assert.equal(await evaluate(`document.getElementById('abDecisionReason-2').textContent`), rationale(2));
  assert.equal(await evaluate(`document.querySelector('#abDecisionReason-1 b') === null`), true);
  await click(firstReason);
  assert.equal(await evaluate(`document.querySelector('${firstReason}').getAttribute('aria-expanded')`), 'false');
  // Visiting either other workspace must leave the human turn and its available moves intact.
  const navigate = async () => {
    const state = () => evaluate(`[autoBattle.street, autoBattle.actorIdx, autoBattle.pot, autoBattle.actionHistory, autoBattle.board,
      abStatus.textContent, abCoach.textContent, [...abActions.querySelectorAll('button, select')].map(el => [el.textContent, el.value, el.disabled])]`);
    const before = await state();
    await click(tab('analysis')); await assertPage('analysis');
    await click(tab('stats')); await assertPage('stats');
    await waitFor(`abStatsStatus.textContent.includes('暂无')`);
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
  assert.ok(await evaluate(`abActions.querySelector('[data-ab-action="call"]').disabled`));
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
  await click('#abSavedHistory > summary');
  await waitFor(`abHistoryStatus.textContent.includes('暂无已保存')`);
  assert.deepEqual(saves, []);
  assert.equal(historyRequests.includes('/api/history/save'), false, 'no save before river settlement');
  await click('#abSavedHistory > summary');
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
  const played = await history();
  await waitFor(`abSaveStatus.textContent.includes('已保存')`);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].actions.map(({street,pos,action,amount}) => [street,pos,action,amount]), played);
  await start('utg');
  assert.match(await hero('preflop','call'), first);
  const modelCalls = [decisions.length, coaches.length];
  const live = () => evaluate('[autoBattle.actorIdx, autoBattle.board, autoBattle.pot, autoBattle.actionHistory, autoBattle.stats, abActions.innerText]');
  const parked = await live();
  await openReplay(app);
  await walkReplay(app, played, ['记录翻前跟注。', advice, null, '记录转牌过牌。', null]);
  await click('#abReplayPrev'); // The river coach is still outstanding, in the next live hand.
  assert.match(await evaluate('abReplayFeedback.innerText'), /暂无/);
  coaches[4].resolve({ text: '上手的河牌点评' });
  await evaluate('window.lastCoach');
  await click('#abReplayRefresh');
  await waitFor(`abReplayFeedback.innerText.includes('上手的河牌点评')`);
  assert.match(await evaluate('abReplayStep.innerText'), /river/);
  assert.deepEqual(await live(), parked, 'replay must leave the live turn and stats untouched');
  assert.equal(await evaluate(`document.querySelectorAll('#abCoach li').length`), 0);
  assert.doesNotMatch(await evaluate('abCoach.textContent'), /上手的河牌点评/);
  assert.deepEqual(await score(), completed);
  await click('#abStopBtn');
  assert.equal(await evaluate(`abStage.querySelectorAll('.battle-seat:not(.hero) .hand-card').length`), 0);
  await app.reload();
  await click(tab('arena'));
  const refreshed = await score();
  const requestsBeforeReplay = historyRequests.length;
  await openReplay(app);
  await click('#abReplayNext');
  assert.equal(await evaluate('abReplayFeedback.querySelector("p").checkVisibility()'), false);
  await click('#abReplayFeedback summary');
  assert.match(await evaluate('abReplayFeedback.innerText'), /测试决策依据 #1/);
  await click('#abHistoryBack');
  await waitFor(`abHistoryList.querySelector('button')`);
  assert.deepEqual(await score(), refreshed);
  assert.deepEqual(historyRequests.slice(requestsBeforeReplay), ['/api/history/list','/api/history/get','/api/history/list']);
  assert.equal(historyRequests.filter(p => p === '/api/history/save').length, 1, 'no second save on stop, reload or replay');
  assert.equal(saves.length, 1);
  assert.deepEqual([decisions.length, coaches.length], modelCalls, 'history navigation must not invoke AI');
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

const resign = '#abResignBtn';
const resignReason = '提前弃牌，按当前牌力结算';

async function resignArena(t, orderedDeck) {
  const app = await arena(t, 'model', orderedDeck);
  await app.click(app.tab('arena')); await app.click('#abLogin'); await app.waitFor('abLogin.hidden');
  // Keep the real turn promise so tests can await the browser applying (or ignoring)
  // a gated response, rather than guessing when the network round trip has finished.
  await app.evaluate('{ const run = abRunNext; abRunNext = (...args) => window.runningTurn = run(...args); }');
  return app;
}

// Drive settlement through the live control. Compare both the table and the server's
// validated snapshot to the exact action boundary at which the player intervened.
async function settleEarly(app, { pot, payouts, net, clicks = 1, heldTurn }) {
  const { evaluate, waitFor, click, history, score, saves, historyRequests } = app;
  const settings = () => evaluate('[abGameType.value, abUserPos.value, autoBattle.gameType, autoBattle.userPos]');
  const originalSettings = await settings(), played = await history();
  const original = await evaluate(`(() => {
    const { capture, board, deck, seats } = autoBattle;
    window.oldTable = { board, deck, seats };
    return { handId: capture.handId, board, deck, stacks: Object.fromEntries(seats.map(s => [s.pos, s.stack])) };
  })()`);
  const eligible = await evaluate('autoBattle.seats.filter(s => !s.isUser && !s.folded).map(s => s.pos).sort()');
  assert.equal(await evaluate('autoBattle.pot'), pot);
  assert.equal(await evaluate('abResignBtn.innerText.trim()'), '提前弃牌，进入下一手');
  if (heldTurn) await evaluate('window.heldTurn = window.runningTurn; void 0');
  const nextTurn = heldTurn && app.plan('fold', 0, true);
  await click(resign, clicks);
  await waitFor(`autoBattle.active && !autoBattle.handOver && autoBattle.capture.handId !== ${JSON.stringify(original.handId)}`);
  if (nextTurn) await nextTurn.started.promise;
  assert.deepEqual(await settings(), originalSettings);
  assert.equal(await evaluate('abAgainBtn.disabled && abStartBtn.disabled && !abStopBtn.disabled && !abResult.checkVisibility()'), true);
  assert.deepEqual(await evaluate('[autoBattle.street, autoBattle.seats[autoBattle.actorIdx].pos, autoBattle.pot, autoBattle.board, autoBattle.actionHistory]'), ['preflop', 'utg', 1.5, [], []]);
  assert.deepEqual(await evaluate('[oldTable.board, oldTable.deck]'), [original.board, original.deck], 'do not burn or deal any more cards in the old hand');
  const stacks = original.stacks;
  for (const [pos, amount] of Object.entries(payouts)) stacks[pos] = Math.round((stacks[pos] + amount) * 10) / 10;
  assert.deepEqual(await evaluate('Object.fromEntries(oldTable.seats.map(s => [s.pos, s.stack]))'), stacks);
  assert.deepEqual((await score()).slice(0,3).map(Number), [1, 0, net]);
  await waitFor(`abSaveStatus.checkVisibility() && abSaveStatus.textContent.includes('已保存')`);
  if (heldTurn) {
    const state = () => evaluate(`[autoBattle.capture.handId, autoBattle.active, autoBattle.handOver, autoBattle.pendingAI,
      autoBattle.street, autoBattle.actorIdx, autoBattle.seats, autoBattle.actionHistory, autoBattle.pot, autoBattle.board,
      autoBattle.deck, autoBattle.stats, abStatus.innerText, abActions.innerText, abSaveStatus.innerText]`);
    const parked = await state();
    heldTurn.gate.resolve(); await evaluate('window.heldTurn');
    assert.deepEqual(await state(), parked, 'the old AI response must not affect the new UTG turn');
  }
  assert.equal(historyRequests.filter(p => p === '/api/history/save').length, 1);
  assert.equal(saves.length, 1);
  const [hand] = saves;
  assert.equal(hand.handId, original.handId);
  assert.deepEqual(hand.actions.map(({street,pos,action,amount}) => [street,pos,action,amount]), played);
  assert.deepEqual(hand.board, original.board);
  assert.equal(hand.reason, resignReason);
  assert.equal(hand.net, net);
  assert.equal(hand.pot, pot);
  assert.deepEqual(hand.payouts, payouts);
  assert.deepEqual([...hand.winners].sort(), Object.keys(payouts).sort());
  assert.deepEqual(hand.pots.map(p => [p.amount, p.refund ?? null, [...p.eligible].sort()]), [[pot, null, eligible]]);
}

test('提前弃牌：首动前点击直接结算，不弹确认，零动作牌局也能保存和复盘', options, async t => {
  const app = await resignArena(t);
  const { evaluate, waitFor, click, start, hero, reload, calls, decisions, coaches } = app;
  await evaluate(`abGameType.value = '6max-200bb'`);
  await start('utg'); await hero('preflop','call');
  await evaluate('window.confirmations = 0; window.confirm = () => { window.confirmations++; return false; }');
  await settleEarly(app, { pot: 1.5, payouts: { co: 1.5 }, net: 0 });
  assert.deepEqual(app.saves[0].actions, []);
  await hero('preflop','call');

  // Delay the following settlement, then fail it. Neither status belongs to the live hand.
  const secondId = await evaluate('autoBattle.capture.handId');
  const gate = Promise.withResolvers();
  app.store.saveHand = async () => { await gate.promise; throw Error('test storage failure'); };
  await click(resign);
  await waitFor(`autoBattle.active && autoBattle.capture.handId !== ${JSON.stringify(secondId)} && abSaveStatus.innerText.includes('正在保存')`);
  const thirdId = await evaluate('autoBattle.capture.handId');
  gate.resolve();
  await waitFor(`/未保存|保存失败/.test(abSaveStatus.innerText)`);
  assert.deepEqual(await evaluate('[autoBattle.capture.handId, autoBattle.active, window.confirmations]'), [thirdId, true, 0]);
  assert.deepEqual((await app.score()).slice(0,3).map(Number), [2, 0, 0]);
  assert.equal(app.saves.length, 1);
  await reload(); await click(app.tab('arena')); await openReplay(app, /UTG.*盈亏/);
  assert.match(await evaluate('abReplayStep.innerText'), /^0 \/ 1/);
  await click('#abReplayNext'); await waitFor('abReplayNext.disabled');
  const summaryText = await evaluate('abReplaySummary.innerText');
  assert.ok(summaryText.includes(resignReason)); assert.match(summaryText, /CO 1\.5 BB/);
  assert.match(await evaluate('abReplaySeats.querySelector(".winner").innerText'), /CO · 201\.5 BB/);
  assert.deepEqual([decisions.length, coaches.length, calls.length], [0,0,0]);
});

test('提前弃牌：AI 行动中双击只结算一次，同点数不同花色平分含未跟注筹码的整池', options, async t => {
  // SB AsKs and HJ KdAh tie above BB AdQd. UTG folded a pair; BTN (hero) holds TT.
  const app = await resignArena(t, makeDeck(['As','Ad','9d','Kd','8s','Tc', 'Ks','Qd','9c','Ah','7s','Th']));
  const { start, history, plan, decisions, coaches } = app;
  plan('fold'); plan('raise', 6); const co = plan('call', 0, true);
  await start('btn'); await co.started.promise;
  assert.deepEqual(await history(), [['preflop','utg','fold',0], ['preflop','hj','raise',6]]);
  // 75 tenths: the first tied seat left of BTN gets the odd chip, not the raiser.
  await settleEarly(app, { pot: 7.5, payouts: { sb: 3.8, hj: 3.7 }, net: 0, clicks: 2, heldTurn: co });
  assert.deepEqual([decisions.length, coaches.length], [4,0]);
});

test('提前弃牌：已弃牌玩家旁观翻牌圈时也能结算，按现有公共牌排除已弃牌对手', options, async t => {
  const app = await resignArena(t);
  const { evaluate, start, hero, submit, history, plan, coaches, decisions } = app;
  plan('fold'); plan('raise', 4); plan('call'); plan('fold'); // UTG (KK) folds; HJ and CO continue.
  plan('call'); plan('check'); plan('bet', 9); const co = plan('call', 0, true);
  await start('sb'); await hero('preflop','fold'); await submit(action('fold'));
  coaches[0].resolve({ text: '记录普通弃牌。' });
  await co.started.promise;
  assert.match(await evaluate('abStatus.innerText'), /旁观中.*CO/);
  assert.deepEqual(await evaluate('autoBattle.board'), board.slice(0,3));
  assert.deepEqual((await history()).filter(([,pos]) => pos === 'sb'), [['preflop','sb','fold',0]]);
  // BB's KQ has paired the Q; CO's TT would win preflop, and folded UTG's KK would beat both.
  await settleEarly(app, { pot: 21.5, payouts: { bb: 21.5 }, net: -0.5, heldTurn: co });
  assert.deepEqual([decisions.length, coaches.length], [9,1]);
});

for (const [mode, source] of [['error','本地策略（ChatGPT 回退）'], ['offline','本地策略（离线）']]) {
  test(`决策来源与玩家点评：${source}`, options, async t => {
    const { evaluate, waitFor, click, tab, hitPoint, start, hero, score, decisions, calls, saves, historyRequests } = await arena(t, mode);
    const width = async () => assert.ok(await evaluate('document.scrollingElement.scrollWidth <= 390'), 'mobile horizontal overflow');
    if (mode === 'offline') await width();
    await click(tab('arena'));
    const fields = await evaluate(`Array.from(document.querySelectorAll('.arena-settings .arena-field :is(label, select)'), el => {
      const { left, right, top, height } = el.getBoundingClientRect();
      return { left, right, center: top + height / 2 };
    })`);
    assert.equal(fields.length, 4);
    assert.ok(fields.every((f, i) => Math.abs(f.center - fields[0].center) <= 1 && (!i || f.left >= fields[i-1].right)), 'both labels and selects should share one row in reading order');
    await hitPoint('#abGameType'); await hitPoint('#abUserPos');
    if (mode === 'offline') { await width(); await hitPoint('#abStartBtn'); }
    await start('hj');
    await hero('preflop','call'); // UTG has acted; no timing race with a second AI decision.
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#abStage + .arena-hand-controls > button'), button => button.id)`),
      ['abStartBtn', 'abResignBtn', 'abStopBtn', 'abAgainBtn'], 'all hand controls stay directly below the live table');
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
    await click('#abLog .reason-toggle');
    assert.match(await evaluate(`document.querySelector('#abLog .decision-reason').innerText`), /行动前底池 1.5 BB.*本地策略/);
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
    await click('#abSavedHistory > summary');
    await waitFor(`abHistoryStatus.textContent.includes('暂无已保存')`);
    assert.deepEqual(saves, []);
    assert.equal(historyRequests.includes('/api/history/save'), false, 'stop must not even attempt to save the partial hand');
    assert.deepEqual(calls, mode === 'error' ? ['decision'] : [], 'offline mode must not contact the model');
  });
}
