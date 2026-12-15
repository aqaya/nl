function postflopLab({num, list}) {
  const fmt = (x, digits = 2) => String(Number(x.toFixed(digits)));
  const pct = fraction => `${fmt(100 * fraction)}%`;
  const chips = (v, key, label, min = 0) => num(v[key], label, min, 1e9, true);
  const percent = (v, key, label) => num(v[key], label, 0, 100);
  const potField = ['pot', '下注前底池（筹码）', '100'];
  const betField = ['bet', '下注额（筹码）', '50'];
  return [
    {
      id: 'geometric', title: '分街打光：每街下几成底池？',
      assumption: '单挑，无抽水。双方每街只下一注且都跟到底。理论上每街按下注前底池的相同比例下注；实操按整筹码四舍五入，最后一街下完余量。',
      fields: [potField, ['stack', '当前有效后手（筹码）', '350'], ['streets', '剩余下注街数（1 至 3）', '3']],
      run(v) {
        let pot = chips(v, 'pot', '下注前底池', 1);
        let stack = chips(v, 'stack', '当前有效后手');
        const streets = num(v.streets, '剩余下注街数', 1, 3, true);
        // After n calls: P(1 + 2r)^n = P + 2S.
        const rate = Math.expm1(Math.log1p(2 * stack / pot) / streets) / 2;
        const lines = [`理论下注尺度：每街下注前底池的 ${pct(rate)}。`];
        for (let i = 0; i < streets; i++) {
          const street = ['翻牌', '转牌', '河牌'][3 - streets + i];
          const bet = i === streets - 1 ? stack : Math.min(stack, Math.round(rate * pot));
          const action = stack === 0 ? '无后手，不再下注' : bet === 0 ? '取整为 0，过牌' : `下注 ${bet}，对手跟注 ${bet}`;
          const before = pot;
          stack -= bet;
          pot += 2 * bet;
          lines.push(`${street}：底池 ${before}，${action}；街末底池 ${pot}，剩余有效后手 ${stack} 筹码。`);
        }
        return lines;
      }
    },
    {
      id: 'semibluff', title: '半诈唬：需要对手弃牌多少次？',
      assumption: '单挑，无抽水。对手只会弃牌或跟注；跟注后不再下注，直接摊牌。胜率按平局分池折算。净收益从下注前算，不与过牌收益比较。',
      fields: [potField, betField, ['equity', '被跟注时的摊牌胜率（%）', '15'], ['fold', '预计对手弃牌率（%）', '40']],
      run(v) {
        const pot = chips(v, 'pot', '下注前底池', 1);
        const bet = chips(v, 'bet', '下注额', 1);
        const equity = percent(v, 'equity', '被跟注时的摊牌胜率');
        const fold = percent(v, 'fold', '预计对手弃牌率');
        const called = (equity * (pot + 2 * bet) - 100 * bet) / 100;
        const threshold = called < 0 ? -called / (pot - called) : 0;
        const ev = (fold * pot + (100 - fold) * called) / 100;
        return [`对手弃牌净赢 ${pot} 筹码；被跟注时平均净收益 ${fmt(called)} 筹码。`,
          `不亏所需最低弃牌率：${pct(threshold)}。${called >= 0 ? '即使每次被跟注也不亏。' : ''}`,
          `对手弃牌率为 ${fold}% 时，下注期望净收益为 ${fmt(ev)} 筹码／次。`];
      }
    },
    {
      id: 'polar', title: '河牌极化下注：诈唬配比与最低防守频率',
      assumption: '单挑河牌，无抽水，下注尺度固定。价值牌被跟注必胜，诈唬牌过牌或被跟注必输；防守方只有抓诈牌，只能跟注或弃牌。以下是双方无差异时的均衡频率。',
      fields: [potField, betField],
      run(v) {
        const pot = chips(v, 'pot', '下注前底池', 1);
        const bet = chips(v, 'bet', '下注额', 1);
        return [`诈唬与价值的组合数比：${bet} : ${pot + bet}（每 100 个价值组合配 ${fmt(100 * bet / (pot + bet))} 个诈唬组合）。`,
          `下注范围中的诈唬占比：${pct(bet / (pot + 2 * bet))}，分母是全部下注组合。`,
          `防守方最低防守频率（MDF）：${pct(pot / (pot + bet))}，即面对该注要跟注的比例，使纯诈唬无利可图。`];
      }
    },
    {
      id: 'implied', title: '隐含赔率：命中后还需对手付多少？',
      assumption: '单挑，无抽水。一次跟注即可看到判定牌；干净命中必胜，未中必输且不再投入。只计算命中时对手未来额外支付的筹码，不计自己未来的下注。',
      fields: [['pot', '跟注前底池（已含对手下注，筹码）', '80'], ['call', '本次需跟注（筹码）', '20'], ['hit', '干净命中率（%）', '16'], ['stack', '跟注后剩余有效后手（筹码）', '100']],
      run(v) {
        const pot = chips(v, 'pot', '跟注前底池', 1);
        const call = chips(v, 'call', '本次需跟注', 1);
        if (call > pot) throw new Error('跟注前底池已含对手下注，不应小于跟注额');
        const hit = percent(v, 'hit', '干净命中率');
        const stack = chips(v, 'stack', '跟注后剩余有效后手');
        const lines = [`当前跟注价格：付 ${call} 筹码争取现有底池 ${pot} 筹码；不靠后续支付需命中 ${pct(call / (pot + call))}。`];
        if (hit === 0) return lines.concat(`命中率为 0%，跟注必亏 ${call} 筹码；任何有限后手都无法补足。`);
        // In chips times percentage points: h * (P + C + extra) >= 100 * C.
        if (hit >= 100 * call / (pot + call)) return lines.concat('当前价格已足够：命中后所需额外支付为 0 筹码。');
        const extra = (100 * call - hit * (pot + call)) / hit;
        lines.push(Number.isFinite(extra) ? `命中时，对手平均至少还需支付约 ${fmt(extra)} 筹码才能保本。` : '命中时所需额外支付超出可显示数值范围。');
        lines.push(`跟注后有效后手 ${stack} 筹码：${hit >= 100 * call / (pot + call + stack) ? '后手足够，但仍须对手实际支付。' : '后手不足，即使命中后赢光对手也不够。'}`);
        return lines;
      }
    }
  ];
}
module.exports = postflopLab;
