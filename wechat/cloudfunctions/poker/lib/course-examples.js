'use strict';

const {abBuildDeck, abBestHandFrom7, abHoleCardsToKey, abRankIndex} = require('./cards');
const deck = abBuildDeck();
const cards = cs => cs.join(' ');
const made = (hole, board) => abBestHandFrom7(hole, board).desc.split(' ')[0];
const bb = x => Math.round(x * 10) / 10;
const bet = (pot, pct) => Math.max(1, bb(pot * pct / 100));
const pct = fraction => `${+(fraction * 100).toFixed(2)}%`;
const available = q => deck.filter(c => !q.heroCards.includes(c) && !q.board.includes(c));

// Witnesses, not a prediction of an opponent's cards. Stop as soon as both
// sides of the comparison are represented; some boards allow only one side.
function opponents(q) {
  const free = available(q), hero = abBestHandFrom7(q.heroCards, q.board).score;
  const result = {};
  for (let i = 0; i < free.length; i++) for (let j = i + 1; j < free.length; j++) {
    const hole = [free[i], free[j]];
    if (q.range && !q.range.includes(abHoleCardsToKey(hole))) continue;
    const score = abBestHandFrom7(hole, q.board).score;
    const key = score < hero ? 'weaker' : score > hero ? 'stronger' : 'tie';
    result[key] ||= cards(hole);
    if (result.weaker && result.stronger) return result;
  }
  return result;
}

function turns(q) {
  const flop = q.board.slice(0, 3), original = q.board[3];
  const texture = c => flop.some(f => f[0] === c[0]) ? '配对' :
    flop.filter(f => f[1] === c[1]).length === 2 ? '第三张同花' :
    flop.every(f => abRankIndex(f) < abRankIndex(c)) ? '高张' : '其他';
  const alternative = available(q).find(c => texture(c) !== '其他' && texture(c) !== texture(original)) || available(q)[0];
  return [original, alternative].map((c, i) => {
    const advice = {
      '配对':`检查 BB 翻牌跟注范围里有多少张 ${c[0]}：持有剩余同点数牌可能已是三条或更强。若更差的牌很难付第二枪，优先过牌`,
      '第三张同花':'把 BB 翻牌跟注的同花听牌移入成牌范围。若自己的下注主要被同花或更强牌支付，减少薄价值下注',
      '高张':`若 BTN 保留较多带 ${c[0]} 的强牌，而 BB 的翻牌跟注以低对为主，可用能被低对支付的牌继续取值；别只因出了高张就开第二枪`,
      '其他':'先看翻牌跟注的对子和听牌是否被反超；若较弱对子仍能支付，可以继续小注取值',
    }[texture(c)];
    return `${i ? '只换转牌' : '沿用本题'}：${cards(flop)} 后发 ${c}，你的 ${cards(q.heroCards)} 是${made(q.heroCards, [...flop,c])}。${advice}。`;
  });
}

function catcher(q, math) {
  const {wins, losses, ties, cost} = math;
  const equity = (wins + ties / 2) / (wins + losses + ties);
  const pre = 2 * q.open + 0.5, pot = bb(pre + 2 * bet(pre, 50));
  const {weaker, stronger} = opponents(q);
  const price = (b, e) => {
    const ev = e * (pot + 2*b) - b;
    const action = Math.abs(ev) < 1e-9 ? '跟注与弃牌等价' : ev > 0 ? '跟注优于弃牌' : '弃牌优于跟注';
    return `下注前底池 ${pot} BB，跟注 ${b} BB 需 ${pct(b/(pot+2*b))} 权益；实际权益 ${pct(e)}，跟注相对弃牌约 ${+ev.toFixed(2)} BB，${action}。`;
  };
  const first = `假定 ${q.range.join('、')} 的可用组合都等频下注：你赢 ${wins} 组（如 ${weaker}），输 ${losses} 组（如 ${stronger}），平 ${ties} 组（各分半池）。${price(cost,equity)}`;
  // Change just the price if a legal bet on the opposite side of break-even
  // exists. At >=50% equity no finite heads-up price can make a call lose.
  const stack = bb(100 - q.open - bet(pre, 50));
  const breakEven = equity < 0.5 ? equity*pot/(1-2*equity) : Infinity;
  const other = math.edge < 0 ? Math.max(1, bb(breakEven / 2)) : Math.min(stack, bb(breakEven + 1));
  const otherEV = equity*(pot + 2*other) - other;
  if (other !== cost && Math.abs(otherEV) > 1e-9 && Math.sign(otherEV) !== math.edge) {
    return [first, `只改下注价格，仍按原范围等频下注。${price(other,equity)}`];
  }
  const onlyWorse = math.edge < 0;
  return [first, `价格不动，只改下注范围：假定 BB 只拿${onlyWorse ? `你能赢的 ${weaker}` : `能赢你的 ${stronger}`} 下注，其余组合都过牌。${price(cost,onlyWorse ? 1 : 0)}`];
}

function river(q, answers) {
  let pot = 2 * (q.open + answers[0]/2) + 0.5;
  for (let street = 1; street <= 2; street++) {
    if (answers[street]) pot = bb(pot + 2*bet(pot,q.menus[street-1][answers[street]-1]));
  }
  const {weaker, stronger, tie} = opponents(q);
  const hand = `${q.board[4]} 落下，你的 ${cards(q.heroCards)} 是${made(q.heroCards,q.board)}`;
  if (!weaker && !stronger) {
    const lead = !answers[2];
    const line = lead ? `转牌过回，BB 向 ${pot} BB 领打 ${bet(pot,50)} BB` : `转牌下注被跟，河牌 BB 过牌，底池 ${pot} BB`;
    return [
      `${line}。${hand}，双方只能平分；若 BB 不弃牌，${lead ? '跟注分池，加注不能多赢' : '直接过牌分池，下注收不到额外价值'}。`,
      `只改弃牌倾向：若有可靠证据 BB 偶尔会放弃平局，可以${lead ? '加注' : '下注'}争取整个底池。收益来自对手可能弃牌，而非你的牌更强。`,
    ];
  }
  if (!answers[2]) {
    const cost = bet(pot,50), line = `转牌过回，${hand}。BB 向 ${pot} BB 领打 ${cost} BB`;
    const odds = pct(cost/(pot+2*cost));
    return [
      `${line}。若领打只来自${stronger ? `比你强的牌（如 ${stronger}），跟注赢不到底池，应弃牌` : `与你平分或被你击败的牌，弃牌反而放弃已有权益；至少跟注`}。`,
      weaker ? `仍面对这笔领打，只改变领打范围：若至少一半是 ${weaker} 这类你能赢的牌，权益就至少 50%，超过跟注门槛 ${odds}。可以跟注；考虑价值加注还要找出会跟加注的更差牌。` :
        `仍面对这笔领打：${tie ? `若范围只含 ${tie} 这样的平局，跟注可分原底池；弃牌拿不到这部分` : '没有更差组合可抓，不要因为下注看似便宜就跟注'}。`,
    ];
  }
  const small = Math.min(...q.menus[2]);
  const line = `转牌下注被跟，${hand}。河牌 BB 过牌，底池 ${pot} BB`;
  return [
    `${line}。${weaker ? `若 ${weaker} 等更差牌愿意跟 ${bet(pot,small)} BB，且比能继续的更强组合多，可以用这档取值` : '没有更差牌能支付价值注；若对手也不弃牌，过牌比下注合算或等价'}。`,
    `仍是 BB 过牌，只改对这档下注的反应：假定更差牌都弃、其余都跟，${stronger ? `例如 ${stronger} 比你强又不会被赶走` : '赶走原本能赢的牌并不增加收益'}。过牌摊牌，不为取值而下注。`,
  ];
}

function examples(state) {
  if (state?.phase !== 'done') return [];
  const {stage, hand:q} = state;
  const spot = `${cards(q.heroCards)} 在 ${cards(q.board)}`;
  const [small, large] = [...(q.menus[0] || [])].sort((a,b) => a-b);
  switch (stage) {
    case 1: return turns(q);
    case 2: {
      const {weaker, stronger} = opponents(q);
      return [
        `${spot} 是一对。若 BB 用 ${weaker} 这类目前落后的牌跟 ${small}% 底池，却对 ${large}% 弃牌，小注能收钱；大注赶走它主要是保护。`,
        `同一翻牌，只收紧 BB 的继续范围：若连 ${small}% 也只能得到 ${stronger} 等更强牌的支付，不要把大注叫作价值下注；可以过牌，让这一对保留摊牌机会。`,
      ];
    }
    case 3: {
      const ace = q.heroCards.find(c => c[0] === 'A' && q.board.filter(b => b[1] === c[1]).length === 3);
      const free = available(q), other = free.find(c => c[0] === 'A');
      const suited = free.filter(c => c[1] === ace[1]).at(-1);
      return [
        `${spot}：你拿着 ${ace}，BB 不可能有 ${ace} ${suited} 这手同花。若你的摊牌价值低、且有更好的非同花牌能被下注打走，可把这手列为诈唬候选。`,
        `只把 ${ace} 换成 ${other}，牌面不动：${ace} ${suited} 回到 BB 的可用组合。若同花属于跟注而非弃牌范围，同尺度诈唬的理由就弱了一层，更倾向过牌。`,
      ];
    }
    case 4: return catcher(q,state.math);
    case 5: {
      const line = `${spot}，BB、CO 都过牌。假设 BB 面对 ${small}% 底池弃牌 60%`;
      return [
        `${line}，而 BB 弃后 CO 只弃 20%，两人都弃仅 12%。若没有后续权益，不宜靠这注偷池；有成牌则分别找两家更差的支付牌。`,
        `只改 CO 的反应：若 BB 弃后 CO 弃 95%，两人都弃升至 57%，超过这档纯诈唬约 ${pct(small/(100+small))} 的门槛。没摊牌价值时可以尝试；有摊牌价值不必硬转诈唬。`,
      ];
    }
    case 6: {
      const pot = 2*q.threeBet+1.5, cost = bet(pot,large), nextPot = bb(pot + 2*cost);
      return [q.depth,100].map((depth,i) => {
        const stack = depth - q.threeBet;
        const plan = i ? '若预计更差牌仍愿意支付，强成牌可用这一档为安全转牌的价值下注建池，不必照搬深筹码时的控池路线' : `若 ${cards(q.heroCards)} 在 ${cards(q.board)} 只够取一街薄价值，可改选过牌或 ${small}% 小注，不为一手边缘牌连续建大池`;
        return `${i ? '只把起始有效筹码改为' : '本题起始有效筹码'} ${depth} BB，3bet 到 ${q.threeBet} BB 被跟，翻牌底池 ${pot} BB、后手 ${stack} BB。若下注 ${cost} BB 被跟，转牌后手约为底池的 ${((stack-cost)/nextPot).toFixed(1)} 倍。${plan}。`;
      });
    }
    case 7: {
      const pre = 2*q.open + 0.5, pot = bb(pre + 2*bet(pre,50)), cost = bet(pot,large);
      const threshold = cost/(pot+cost);
      return [q.folds, q.samples-q.folds].map((folds,i) => `${i ? '只改弃牌次数' : `本题 ${spot}`}：相近河牌 ${q.samples} 次中弃 ${folds} 次。假设尺度与本题的 ${cost} BB 可比，样本弃牌率 ${pct(folds/q.samples)}${folds/q.samples > threshold ? ' 高于' : ' 不高于'}纯诈唬的盈亏线 ${pct(threshold)}。${folds/q.samples > threshold ? '没摊牌价值时可考虑诈唬；有价值的牌不必转诈唬' : '减少这档纯诈唬，成牌先找能支付的更差牌'}，不要把样本当保证。`);
    }
    case 8: return river(q,state.answers);
    default: throw new RangeError('未知课程阶段');
  }
}

module.exports = {examples};
