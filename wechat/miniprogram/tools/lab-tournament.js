// mask 表示已经排定的前几名（不区分顺序）；每条转移恰好结算一个名次。
// 对局最多产生一个零筹码席位，它不参与抽取，自动保留末名保底分。
function icmAboveFloor(stacks, prizes) {
  const n = stacks.length, count = 1 << n, floor = prizes[n - 1];
  const prob = Array(count).fill(0), equity = Array(n).fill(0);
  prob[0] = 1;
  for (let mask = 0; mask < count; mask++) {
    if (!prob[mask]) continue;
    let rank = 0, remaining = 0;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) rank++; else remaining += stacks[i];
    }
    if (!remaining || prizes[rank] === floor) continue;
    for (let i = 0; i < n; i++) {
      if ((mask & (1 << i)) || !stacks[i]) continue;
      const p = prob[mask] * (stacks[i] / remaining);
      prob[mask | (1 << i)] += p;
      equity[i] += p * (prizes[rank] - floor);
    }
  }
  return equity;
}

function tournamentLab({num, list}) {
  const max = 1e9, fmt = x => String(Number(x.toPrecision(10)));
  const tournamentFields = () => [
    ['stacks', '各席筹码（正整数，逗号分隔）', '3000,2000,1000'],
    ['payouts', '从冠军起的名次训练分（逗号分隔）', '60,30,10']
  ];
  function tournament(v) {
    const stacks = list(v.stacks, '各席筹码', 1, max, true);
    if (stacks.length < 2 || stacks.length > 9) throw Error('席位数须为 2–9');
    const prizes = list(v.payouts, '名次训练分', 0, max).slice();
    if (!prizes.length || prizes.length > stacks.length) throw Error('请填写至少一个名次，且不能多于席位数');
    if (prizes.some((p, i) => i && p > prizes[i - 1])) throw Error('名次训练分须按非递增顺序填写');
    while (prizes.length < stacks.length) prizes.push(0);
    return {stacks, prizes, floor: prizes[prizes.length - 1]};
  }
  const icm = {
    id: 'icm', title: '各席 ICM 训练分',
    assumption: '所有剩余选手均在列表内；ICM 按剩余筹码比例逐名分配，不考虑位置或技术差异。未填名次计零分，仅作训练。',
    fields: tournamentFields(),
    run(v) {
      const {stacks, prizes, floor} = tournament(v);
      const equity = icmAboveFloor(stacks, prizes).map(e => e + floor);
      return equity.map((e, i) => `席位 ${i + 1}：${fmt(e)} 训练分`)
        .concat(`合计：${fmt(equity.reduce((a, b) => a + b, 0))} 训练分`);
    }
  };
  const call = {
    id: 'icm-call', title: '单挑跟注的 ICM 门槛',
    assumption: '弃牌时各席筹码等于输入基线；无死钱，忽略平局。仅我方与对手等额对押，输赢只转移一份对押筹码，其他席不变。仅计训练分。',
    fields: tournamentFields().concat([
      ['hero', '我方席位（从 1 起）', '2'], ['villain', '对手席位（从 1 起）', '1'],
      ['stake', '每方对押筹码（正整数）', '2000']
    ]),
    run(v) {
      const {stacks, prizes, floor} = tournament(v);
      const h = num(v.hero, '我方席位', 1, stacks.length, true) - 1;
      const o = num(v.villain, '对手席位', 1, stacks.length, true) - 1;
      if (h === o) throw Error('我方和对手必须是不同席位');
      const stake = num(v.stake, '每方对押筹码', 1, Math.min(stacks[h], stacks[o]), true);
      function value(transfer) {
        const s = stacks.slice();
        s[h] += transfer; s[o] -= transfer;
        return icmAboveFloor(s, prizes)[h];
      }
      const fold = value(0), win = value(stake), lose = value(-stake);
      const lines = [`弃牌基线：${fmt(fold + floor)} 训练分`, `跟注赢：${fmt(win + floor)} 训练分`,
        `跟注输：${fmt(lose + floor)} 训练分`, '筹码跟注门槛：50%（投入一份，争取两份）'];
      if (win <= lose) return lines.concat('ICM 盈亏平衡胜率：无唯一定义（输赢训练分无可分辨差值）', '风险溢价：不适用');
      const threshold = 100 * (fold - lose) / (win - lose);
      const percent = x => String(Number(x.toFixed(6)));
      return lines.concat(`ICM 盈亏平衡胜率：${percent(threshold)}%`, `风险溢价：${percent(threshold - 50)} 个百分点`);
    }
  };
  const levelFields = (prefix, label, defaults) => [
    ['SB', '小盲'], ['BB', '大盲'], ['Ante', '每人每手前注'], ['BBA', '大盲位每次额外前注']
  ].map(([key, name], i) => [prefix + key, label + name, defaults[i]]);
  const orbit = {
    id: 'orbit', title: '盲注压力与可撑圈数',
    assumption: '人数、筹码固定，分别把两个级别视为一直不变。每圈轮庄一周；普通前注每手交，大盲前注（BBA）每圈只交一次。不用的前注填 0。M 是筹码除以每圈成本，不预测实际出局时间。',
    fields: [['stack', '当前训练筹码', '12000'], ['seats', '桌上人数', '6']].concat(
      levelFields('now', '当前', ['100','200','0','200']), levelFields('next', '下级', ['150','300','0','300'])),
    run(v) {
      const stack = num(v.stack, '当前训练筹码', 1, max, true), seats = num(v.seats, '桌上人数', 2, 9, true);
      function cost(prefix, label) {
        const read = (key, name, min) => num(v[prefix + key], label + name, min, max, true);
        const sb = read('SB', '小盲', 0), bb = read('BB', '大盲', 1);
        if (sb > bb) throw Error(label + '小盲不能超过大盲');
        return sb + bb + seats * read('Ante', '每人每手前注', 0) + read('BBA', '大盲位前注', 0);
      }
      const cur = cost('now', '当前'), next = cost('next', '下级');
      const row = (label, c) => `${label}每圈成本：${c} 训练筹码；M：${fmt(stack / c)} 圈`;
      return [row('当前', cur), row('下级', next), `下级每圈成本变化：${fmt(100 * (next - cur) / cur)}%（相对当前）`];
    }
  };
  return [icm, call, orbit];
}

module.exports = tournamentLab;
