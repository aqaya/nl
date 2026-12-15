'use strict';

// Server only. The author supplies cards, betting parameters and choice menus,
// not prose: there is no channel for an answer or a later card in question text.
const { randomInt } = require('node:crypto');
const { abBuildDeck, abBestHandFrom7, abHoleCardsToKey, abRankIndex } = require('./cards');
const deck = abBuildDeck();
const streets = ['翻前', '翻牌', '转牌', '河牌'];
const counts = [0, 3, 4, 5];
const lessons = [null,
  // The third field is the generator's focus; the fourth addresses the player.
  ['转牌对双方范围的影响 ★★★★★', 4, '从翻牌跟注范围出发，这张转牌如何改变双方的强牌分布？据此选择行动。',
    '大盲在翻牌跟了你的下注。这张转牌如何改变双方可能持有的强牌？你会随后过牌，还是下注？如果下注，你会选哪个尺度？'],
  ['价值下注与过度保护 ★★★★★', 3, '哪些更差的牌愿意继续，哪些牌仅被迫放弃权益？选择价值与保护相称的行动。',
    '如果你在翻牌下注，大盲有哪些比你弱的牌会跟注，又有哪些仍有机会反超的牌会弃掉？权衡价值与保护，你会过牌还是下注？下多少？'],
  ['河牌诈唬与阻断牌 ★★★★★', 5, '考虑底牌移除了哪些跟注和弃牌组合，这里应摊牌还是诈唬？',
    '你的两张底牌移除了哪些原本可能跟注或弃牌的组合？大盲在河牌过牌后，你会过牌摊牌，还是下注？如果下注，你会选哪个尺度？'],
  ['组合数与抓诈唬 ★★★★★', 5, '扣除已知牌后，按对手下注范围的剩余组合及底池赔率，选择跟注或弃牌。',
    '扣除与已知牌冲突的组合后，你对这个下注范围有多少权益？对照跟注所需的底池赔率，你会跟注还是弃牌？'],
  ['多人底池决策 ★★★★', 3, '两名对手都仍在局；考虑两段继续范围，选择行动。',
    '两人都过牌到了你。如果你下注，翻前开池的 CO 和跟注的大盲分别可能拿什么牌继续？在这个三人底池里，你会过牌还是下注？下多少？'],
  ['深筹码3bet底池 ★★★★', 3, '在这个深筹码 3bet 底池中，考虑有效后手、坚果潜力与后续街尺度，选择行动。',
    'CO 跟了你的翻前再加注，现在过牌到你。以当前底池和身后的筹码来看，你希望这个底池增长多快？请选择翻牌过牌或一个下注尺度。'],
  ['针对娱乐玩家的剥削 ★★★★', 5, '基于这个对手的实际样本，而非仅凭娱乐玩家标签，你会怎样调整河牌策略？',
    '结合大盲以往面对河牌下注的记录，以及你这手牌的摊牌价值，你会过牌摊牌，还是下注？如果下注，你会选哪个尺度？'],
  ['完整牌局动态决策 ★★★★★', 5, '按已发生的行动和当前可见牌面选择行动。'],
];
const cap = 8192;
const bad = message => { throw new Error(message); };
const insist = (ok, message) => { if (!ok) bad(message); };
const keys = (o, ks) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === ks.length && ks.every(k => Object.hasOwn(o, k));
const integer = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const bb = n => Math.round(n * 10) / 10;
function parse(text) {
  insist(typeof text === 'string' && Buffer.byteLength(text) <= cap, '回复须为 8192 字节以内的 JSON。');
  const t = text.trim(), fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  return JSON.parse(fence ? fence[1] : t);
}
function prepare(c) {
  insist(keys(c, ['stage']) && integer(c.stage, 1, 8), '课程阶段须为 1 至 8 的整数。');
  return { stage:c.stage, anchor:deck[randomInt(deck.length)] };
}
const extras = {4:['range','wager'], 6:['threeBet','depth'], 7:['samples','folds']};
function questionPrompt({stage, anchor}, withKey = false) {
  const [title, count, focus] = lessons[stage];
  return `为无限注德州课程「${title}」新编一道结构化选择题。教学目标：${focus}\n` +
    (withKey ? '只输出含 question、answerKey 的 JSON 对象。question 是题面对象，' : '你是出题人，不解题。只输出一个 JSON 对象（不超过 8192 字节），') +
    `字段恰为 ${['heroCards','board','open','menus',...(extras[stage] || [])].join(', ')}。` +
    `heroCards 两张且包含 ${anchor}，board ${count} 张，按发牌顺序，牌码如 As、Th，不可重复。open 为 2、2.5 或 3（开池 BB）。` +
    (stage === 4 ? 'menus 填空数组。' : `menus 是 ${stage === 8 ? 3 : 1} 个二元数组${stage === 8 ? '，依次用于翻牌、转牌、河牌' : ''}；` +
      '每个二元数组是你为此牌面设计的两个下注尺度（25 至 100 的整数底池百分比，至少相差 10 个百分点），另有过牌选项。') +
    `\n按以下实际路线配牌和选项：${({
      1:'BTN 开池、BB 跟；翻牌 BB 过牌跟注半池。BB 转牌过牌。转牌须为高过整个翻牌面的高张、使公共牌配对的牌、或第三张同花牌，以便比较双方范围变化。',
      2:'BTN 开池、BB 跟，翻牌 BB 过牌。hero 要有底牌参与的一对成牌（口袋对或击中一张公共牌），能讨论较差牌支付。',
      3:'BTN 开池、BB 跟；翻牌过牌跟注半池，转牌双方过牌，河牌 BB 过牌。河牌面恰三张同花，hero 只持一张该花色的 A，最终至多一对。',
      4:'BTN 开池、BB 跟；翻牌过牌跟注半池，转牌双方过牌，河牌 BB 领打。wager 是 40 至 150 的整数底池百分比。range 是 2 至 4 个不同的标准手牌类（如 QQ、AKs、JTo，大牌在前）。假定 BB 仅用这些类中所有可用组合等频下注；必须既有赢 hero 的组合，也有输给 hero 的组合。',
      5:'CO 开池，hero BTN 跟注，BB 跟注。翻牌 BB 和 CO 都过牌，三人都仍在局。',
      6:'CO 开池、hero BTN 3bet、CO 跟注，翻牌 CO 过牌。threeBet 为 9 至 12 的整数（加注到多少 BB），depth 为 200 至 300 的整数（起始有效 BB）。',
      7:'BTN 开池、娱乐玩家 BB 跟；翻牌过牌跟注半池，转牌双方过牌，河牌 BB 过牌。samples 为 12 至 40 的整数，folds 为此前相似河牌过牌后面对下注的弃牌次数；选有明显倾向的样本（至多 25% 或至少 75% 弃牌）。',
      8:'hero BTN 已决定开池，翻前选较小、常规或较大开池尺度（open、open+0.5、open+1 BB）。BB 跟注。翻牌和转牌 BB 过牌，玩家可过牌或下注，下注则 BB 跟注。若转牌过回，河牌 BB 领打半池，否则 BB 过牌。为同一手牌设计三个有意义的后续决策，不预设玩家实际选择。',
    })[stage]} ${withKey ? 'question 内' : ''}只给参数，不给暗牌、题解、推荐选项或任何文字字段。`;
}

// A class such as AKs denotes *all* its unblocked combos at equal weight.
// Reject degenerate ranges rather than asking the coach to invent missing bluffs.
function checkCatcher(q) {
  insist(Array.isArray(q.range) && integer(q.range.length, 2, 4) && new Set(q.range).size === q.range.length &&
    integer(q.wager, 40, 150), '河牌范围或下注比例无效。');
  const remaining = deck.filter(c => !q.heroCards.includes(c) && !q.board.includes(c));
  const score = abBestHandFrom7(q.heroCards, q.board).score, seen = new Set();
  let wins = 0, losses = 0, ties = 0;
  for (let i = 0; i < remaining.length; i++) for (const b of remaining.slice(i + 1)) {
    const hand = [remaining[i], b], key = abHoleCardsToKey(hand);
    if (!q.range.includes(key)) continue;
    seen.add(key);
    const other = abBestHandFrom7(hand, q.board).score;
    if (score > other) wins++; else if (score < other) losses++; else ties++;
  }
  insist(seen.size === q.range.length && wins && losses, '抓诈题必须包含可用、更强和更弱的组合。');
  const pre = 2*q.open + 0.5, pot = bb(pre + 2*size(pre,50)), cost = size(pot,q.wager);
  const edge = (2*wins + ties)*Math.round(10*(pot + 2*cost)) - 2*(wins + ties + losses)*Math.round(10*cost);
  return {wins,losses,ties,cost,threshold:cost/(pot+2*cost),edge:Math.sign(edge)};
}
function deal({stage, anchor}, text) {
  const q = parse(text);
  insist(keys(q, ['heroCards','board','open','menus',...(extras[stage] || [])]), '出题 JSON 字段不符。');
  insist(Array.isArray(q.heroCards) && q.heroCards.length === 2 && q.heroCards.includes(anchor) &&
    Array.isArray(q.board) && q.board.length === lessons[stage][1], '手牌或公共牌数量不符。');
  const all = [...q.heroCards, ...q.board];
  insist(all.every(c => deck.includes(c)) && new Set(all).size === all.length, '出现重复或非法牌。');
  insist([2,2.5,3].includes(q.open) && Array.isArray(q.menus) && q.menus.length === (stage === 8 ? 3 : stage === 4 ? 0 : 1) &&
    q.menus.every(m => Array.isArray(m) && m.length === 2 && m.every(n => integer(n,25,100)) && Math.abs(m[0]-m[1]) >= 10), '下注选项无效。');
  if (stage === 1) {
    const flop = q.board.slice(0,3), turn = q.board[3];
    insist(flop.every(c => abRankIndex(c) < abRankIndex(turn)) || flop.some(c => c[0] === turn[0]) ||
      flop.filter(c => c[1] === turn[1]).length === 2, '需要改变范围分布的高张、配对或第三张同花转牌。');
  }
  if (stage === 2) insist(abBestHandFrom7(q.heroCards,q.board).cat === 1 && (q.heroCards[0][0] === q.heroCards[1][0] ||
    q.heroCards.some(c => q.board.some(b => b[0] === c[0]))), '价值题须有底牌参与的一对。');
  if (stage === 3) insist(abBestHandFrom7(q.heroCards,q.board).cat <= 1 && q.heroCards.some(c => c[0] === 'A' &&
    q.board.filter(b => b[1] === c[1]).length === 3 && q.heroCards.filter(b => b[1] === c[1]).length === 1), '需要未成同花的 A 阻断牌。');
  const math = stage === 4 ? checkCatcher(q) : null;
  if (stage === 6) insist(integer(q.depth,200,300) && integer(q.threeBet,9,12), '深筹码或 3bet 尺度不符。');
  if (stage === 7) insist(integer(q.samples,12,40) && integer(q.folds,0,q.samples) &&
    (4*q.folds <= q.samples || 4*q.folds >= 3*q.samples), '需要有实际倾向的有效读牌样本。');
  return {stage, phase:'hero', hand:q, ...(math && {math}), answers:[]};
}

const size = (pot, percent) => Math.max(1, bb(pot * percent / 100));
function menu(pot, percentages) {
  return [0,...percentages.map(p => size(pot,p))];
}
const betLabels = sizes => sizes.map(n => n ? `下注 ${n} BB` : '过牌');
function question(s, at) {
  const {stage, hand:q} = s;
  let pot, stack, history, choices, prompt = lessons[stage][3], call = 0;
  let read = '';
  const board = q.board.slice(0, stage === 8 ? counts[at] : q.board.length);
  const street = streets[counts.indexOf(board.length)];
  if (stage === 8) {
    const opens = [q.open, q.open + 0.5, q.open + 1];
    // No folded branch is carried forward. Reconstruct from submitted indices,
    // not from a speculative line written before the player chose their sizes.
    history = '翻前，你之前的玩家都已弃牌。'; stack = 150; pot = 1.5;
    if (!at) {
      history += '你和两名盲位玩家仍在局，小盲和大盲都还没行动。';
      prompt = '你已决定从按钮位开池。底池里只有两笔盲注，结合你的底牌，你要加注到多少 BB？';
      choices = opens.map(n => `开池到 ${n} BB`);
    } else {
      const open = opens[s.answers[0]];
      history += `你开池到 ${open} BB，小盲弃牌，大盲跟注，两人进入翻牌。`; stack -= open; pot = 2*open + 0.5;
      for (let i = 1; i <= at; i++) {
        if (i === 3 && s.answers[2] === 0) {
          const bet = size(pot,50);
          history += `河牌 BB 向 ${pot} BB 底池领打 ${bet} BB。`;
          pot = bb(pot + bet); stack = bb(stack - bet);
          call = bet;
          prompt = `转牌双方过牌后，大盲在河牌率先下注。面对这 ${bet} BB，你会弃牌、跟注，还是加注？`;
          choices = ['弃牌',`跟注 ${bet} BB`,`加注到 ${bb(3*bet)} BB`]; break;
        }
        history += `${streets[i]} BB 过牌。`;
        const sizes = menu(pot,q.menus[i-1]);
        if (i === at) {
          if (i === 1) prompt = '大盲跟了你的开池，在翻牌过牌到你。结合这三张公共牌，你会随后过牌，还是下注？如果下注，下多少？';
          if (i === 2) prompt = (s.answers[1] === 0 ? '翻牌双方都过牌了。' : '大盲在翻牌跟了你的下注。') +
            '现在大盲在转牌过牌。结合这张新牌，你会过牌还是下注？如果下注，下多少？';
          if (i === 3) prompt = '大盲跟了你的转牌下注，现在河牌过牌到你。你会过牌摊牌，还是再下一注？如果下注，下多少？';
          choices = betLabels(sizes); break;
        }
        const paid = sizes[s.answers[i]];
        history += paid ? `你下注 ${paid} BB，BB 跟注。` : '你过牌。';
        pot = bb(pot + 2*paid); stack = bb(stack - paid);
      }
    }
  } else {
    const open = q.open;
    pot = 2*open + 0.5; stack = 100 - open;
    history = `翻前，你开池到 ${open} BB，只有大盲跟注，两人进入翻牌。`;
    if (stage === 5) {
      pot = 3*open + 0.5;
      history = `翻前，你右手的 CO 位开池到 ${open} BB，你跟注，小盲弃牌，大盲跟注。翻牌 BB、CO 依次过牌，三人仍在局。`;
    } else if (stage === 6) {
      pot = 2*q.threeBet + 1.5; stack = q.depth - q.threeBet;
      history = `起始有效筹码 ${q.depth} BB。翻前，你右手的 CO 位开池到 ${open} BB，你 3bet 到 ${q.threeBet} BB。两名盲位玩家弃牌，CO 跟注，两人进入翻牌。翻牌 CO 过牌。`;
    } else {
      if (board.length >= 4) {
        const bet = size(pot,50); history += `翻牌 BB 过牌，你下注 ${bet} BB，BB 跟注。`;
        pot = bb(pot + 2*bet); stack = bb(stack - bet);
      }
      if (board.length === 5) history += '转牌双方过牌。';
      if (stage === 4) {
        const bet = size(pot,q.wager);
        history += `河牌 BB 向 ${pot} BB 的底池下注 ${bet} BB。`;
        read = `题设：BB 只用 ${q.range.join('、')} 下注，其中所有可用组合等频下注。`;
        call = bet;
        pot = bb(pot + bet); stack = bb(stack - bet); choices = ['弃牌',`跟注 ${bet} BB`];
      } else history += `${street} BB 过牌。`;
      if (stage === 7) read = `对手记录：大盲是一名娱乐玩家。此前有 ${q.samples} 次相似局面：他在河牌过牌后面对下注，其中弃牌 ${q.folds} 次。`;
    }
    choices ||= betLabels(menu(pot,q.menus[0]));
  }
  const context = [
    `${lessons[stage][0]}｜${street}`,
    '你在按钮位（BTN）。小盲位投入 0.5 BB，大盲位（BB）投入 1 BB；无前注、无抽水。',
    `${history}当前底池 ${pot} BB，有效后手 ${stack} BB。`,
  ];
  if (!board.length) context.push('底池里只有两笔盲注，有效后手按投入盲注前的起始有效筹码计。');
  if (call) context.push(`底池已含大盲刚下的 ${call} BB，不含你的跟注；有效后手按你跟平后计算。`);
  if (read) context.push(read);
  return {prompt, context:context.join('\n'), heroCards:q.heroCards.slice(), board, choices};
}
const total = s => s.stage === 8 ? 4 : 1;
const current = s => Math.min(s.answers.length, total(s) - 1);
function view(s) {
  const at = current(s), result = {stage:s.stage, phase:s.phase, question:question(s,at), step:at+1, total:total(s), feedback:''};
  if (s.phase === 'done') {
    if (s.optionNotes) {
      result.reviewSteps = s.solutions.map((sol,i) => {
        const q = question(s,i);
        return {street:streets[counts.indexOf(q.board.length)],selection:q.choices[s.answers[i]],...sol,
          options:q.choices.map((label,j) => ({label,note:s.optionNotes[i][j]}))};
      });
      result.examples = s.examples;
    }
    result.selection = result.question.choices[s.answers[at]];
    result.solution = {...s.solutions[at]};
    result.feedback = s.solutions.map((sol,i) => {
      const q = question(s,i);
      return `${streets[counts.indexOf(q.board.length)]}：你选「${q.choices[s.answers[i]]}」，推荐「${sol.recommended}」。${sol.explanation}\n对比：${sol.comparison}\n要点：${sol.takeaway}`;
    }).join('\n\n');
  }
  return result;
}
function phase(s, expected) { insist(s.phase === expected, '当前阶段不能执行此操作。'); }
function act(s, request) {
  phase(s,'hero');
  insist(keys(request,['action','amount']) && request.action === 'answer' &&
    integer(request.amount,0,question(s,current(s)).choices.length-1), '须提交有效的选项下标（从 0 开始）。');
  s.answers.push(request.amount);
  if (s.answers.length === total(s)) s.phase = 'review';
  return s;
}
function opponentPrompt() { bad('课程没有单独的对手回合。'); }
function opponent() { bad('课程没有单独的对手回合。'); }
function reviewPrompt(s) {
  phase(s,'review');
  const decisions = s.answers.map((chosen,i) => ({...question(s,i), chosen}));
  return `你是独立解题的扑克教练。逐题求解，仅依据该步可见信息，不用后街倒推，不假定暗牌。针对「${lessons[s.stage][0]}」写简短、可公开的中文教学点评，不输出内部思考过程。` +
    (s.math ? `经逐组合核算：玩家领先 ${s.math.wins}、落后 ${s.math.losses}、平局 ${s.math.ties}，跟注所需权益 ${(100*s.math.threshold).toFixed(2)}%。请据此比较弃牌与跟注，不另行假定诈唬频率。` : '') +
    `按原顺序只返回 {"solutions":[{"recommended":0,"explanation":"推荐的核心依据","comparison":"与玩家所选具体比较，相同则对比替代项","takeaway":"可迁移的要点"}]}。` +
    `恰好 ${decisions.length} 项，recommended 和 chosen 均为该题从 0 开始的选项下标。每条 explanation、comparison、takeaway 分别不超过 240、180、120 个 UTF-8 字节。\n` + JSON.stringify(decisions);
}
function review(s, text) {
  phase(s,'review');
  const r = parse(text);
  insist(keys(r,['solutions']) && Array.isArray(r.solutions) && r.solutions.length === total(s), '必须逐项点评全部已提交决定。');
  const solutions = r.solutions.map((v,i) => {
    const choices = question(s,i).choices;
    insist(keys(v,['recommended','explanation','comparison','takeaway']) && integer(v.recommended,0,choices.length-1), '推荐须为本题有效选项。');
    if (s.math?.edge) insist(v.recommended === Number(s.math.edge > 0), '推荐与实际组合权益和跟注价格不符。');
    const sol = {recommended:choices[v.recommended]};
    for (const [k,max] of [['explanation',240],['comparison',180],['takeaway',120]]) {
      insist(typeof v[k] === 'string' && v[k].trim() && Buffer.byteLength(JSON.stringify(v[k])) - 2 <= max, '点评字段为空或超长。');
      sol[k] = v[k].trim();
    }
    return sol;
  });
  s.solutions = solutions; s.phase = 'done'; return s;
}
module.exports = { prepare, questionPrompt, deal, view, act, opponentPrompt, opponent, reviewPrompt, review };
