function tableLab({num, list}) {
  const chips = (raw, label, min) => num(raw, label, min, 1e9, true);
  return [
    {
      id: 'reopen', title: '全下后能否再加注',
      assumption: '无限注，同一轮中你已跟平上一次完整下注或加注，随后只有一次全下。假定筹码足够且另有对手可跟注；不处理连续多个短加注或首个下注不足最低额的情形。',
      fields: [
        ['calledTo', '你本轮已跟到的总额', '100'],
        ['increment', '上次完整加注的增量（首次下注填下注额）', '60'],
        ['allInTo', '对手全下后的本轮总额', '160']
      ],
      run(v) {
        const called = chips(v.calledTo, '已跟到的总额', 1);
        const full = chips(v.increment, '上次完整加注的增量', 1);
        const to = chips(v.allInTo, '全下总额', 1);
        if (full > called) throw new Error('完整加注的增量不能大于已跟到的总额');
        const delta = to - called;
        if (delta <= 0) return [
          `全下跟注（${delta === 0 ? '跟平' : '筹码不足，未跟平'}），没有加注。`,
          `不重开：你无需补筹码，不能再加注。有加注权者最低加到 ${called + full}。`
        ];
        if (delta < full) return [
          `全下短加注：增加 ${delta}，不足完整增量 ${full}。`,
          `不重开：你只能补跟 ${delta} 或弃牌。有加注权者最低加到 ${to + full}。`
        ];
        return [
          `全下完整加注：增加 ${delta}，达到或超过完整增量 ${full}。`,
          `重开：你可以弃牌、补跟 ${delta} 或再加注；最低再加到 ${to + delta}。`
        ];
      }
    },
    {
      id: 'sidepots', title: '主池、边池与未跟注退回',
      assumption: '输入整手牌各座累计投入的整数筹码，座号从 1 开始；不扣抽水。弃牌者的投入仍计入池中，但不能赢池。',
      fields: [
        ['contributions', '按座号填写累计投入（逗号分隔）', '40,100,100,130'],
        ['folded', '弃牌座号（逗号分隔，无则留空）', '2']
      ],
      run(v) {
        const amounts = list(v.contributions, '各座累计投入', 0, 1e9, true);
        if (amounts.length < 2) throw new Error('至少需要两个座位');
        const folds = (v.folded || '').trim() ? list(v.folded, '弃牌座号', 1, amounts.length, true) : [];
        const folded = new Set(folds);
        if (folded.size !== folds.length) throw new Error('弃牌座号不能重复');
        const levels = [...new Set(amounts.filter(x => x > 0))].sort((a, b) => a - b);
        if (!levels.length) throw new Error('至少要有一个座位投入筹码');
        let previous = 0, pots = 0, returned = 0;
        const lines = [];
        levels.forEach((level, i) => {
          const seats = amounts.map((x, j) => x >= level ? j + 1 : 0).filter(Boolean);
          const eligible = seats.filter(s => !folded.has(s));
          if (!eligible.length) throw new Error(`投入超过 ${previous} 至 ${level} 的一层无人有资格领取，请检查投入及弃牌座号`);
          const amount = (level - previous) * seats.length;
          if (seats.length === 1) {
            returned = amount;
            lines.push(`未被跟注：退回 ${returned} 给 ${seats[0]} 号座。`);
          } else {
            pots += amount;
            lines.push(`${i === 0 ? '主池' : '边池' + i}（超过 ${previous} 至 ${level}）：${amount} 筹码；有资格：${eligible.join('、')} 号座。`);
          }
          previous = level;
        });
        const total = amounts.reduce((sum, x) => sum + x, 0);
        lines.push(`总投入 ${total} = 各池合计 ${pots} + 未跟注退回 ${returned}。`);
        return lines;
      }
    },
    {
      id: 'run-twice', title: '河牌发两次：命中率与方差',
      assumption: '只剩河牌，从同一组未知牌不放回发两次，不用独立发牌近似。干净补牌集合固定，不考虑补牌变化；命中即赢，否则输，无平局。底池按 1 计，两次各分半池。',
      fields: [
        ['unknown', '未知牌数', '46'],
        ['outs', '固定干净补牌数', '9']
      ],
      run(v) {
        const n = num(v.unknown, '未知牌数', 2, 52, true);
        const k = num(v.outs, '干净补牌数', 0, n, true);
        const miss = n - k, pairs = n * (n - 1);
        const prob = count => `${count}/${pairs}（${(100 * count / pairs).toFixed(2)}%）`;
        const onceVar = k * miss / (n * n);
        const twiceVar = onceVar * (n - 2) / (2 * (n - 1));
        return [
          `两次命中：${prob(k * (k - 1))}，赢全池。`,
          `恰好一次命中：${prob(2 * k * miss)}，赢半池。`,
          `两次均未命中：${prob(miss * (miss - 1))}，未赢得筹码。`,
          `两种发法的期望所得均为 ${k}/${n} 个底池。`,
          `所得方差（底池²）：发一次 ${onceVar.toFixed(6)}，发两次 ${twiceVar.toFixed(6)}。`
        ];
      }
    }
  ];
}
module.exports = tableLab;
