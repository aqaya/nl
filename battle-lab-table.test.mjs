import assert from 'node:assert/strict';
import test from 'node:test';
import input from './wechat/miniprogram/tools/lab-input.js';
import tableLab from './wechat/miniprogram/tools/lab-table.js';

const defs = tableLab(input);
const byId = Object.fromEntries(defs.map(d => [d.id, d]));
const reopen = to => byId.reopen.run({ calledTo: '100', increment: '60', allInTo: to }).join('\n');
const pots = (contributions, folded = '') => byId.sidepots.run({ contributions, folded });
const rivers = (unknown, outs) => byId['run-twice'].run({ unknown, outs });

test('三个工具的默认字符串可直接计算并展示', () => {
  assert.deepEqual(Object.keys(byId), ['reopen', 'sidepots', 'run-twice']);
  for (const d of defs) {
    assert.ok(d.title && d.assumption);
    const defaults = {};
    for (const [key, label, value] of d.fields) {
      assert.match(label, /[一-鿿]/);
      assert.equal(typeof value, 'string');
      defaults[key] = value;
    }
    const lines = d.run(defaults);
    assert.ok(Array.isArray(lines) && lines.length && lines.every(s => typeof s === 'string'));
  }
});

test('全下跟注、短加注、恰好和超过完整增量', () => {
  for (const to of ['80', '100']) {
    assert.match(reopen(to), /全下跟注[\s\S]*不重开[\s\S]*最低加到 160/);
  }
  assert.match(reopen('159'), /短加注[\s\S]*不重开[\s\S]*补跟 59[\s\S]*最低加到 219/);
  assert.match(reopen('160'), /完整加注[\s\S]*重开：[\s\S]*最低再加到 220/);
  assert.match(reopen('180'), /完整加注[\s\S]*重开：[\s\S]*最低再加到 260/);
  assert.throws(() => reopen('0'));
  assert.throws(() => byId.reopen.run({ calledTo: '30', increment: '60', allInTo: '80' }), /增量/);
});

test('边池逐层保留弃牌筹码：只有一个合资格者仍可构成池', () => {
  const lines = pots('0,30,70,100', '3');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /主池.*90 筹码；有资格：2、4 号座/);
  assert.match(lines[1], /边池1.*80 筹码；有资格：4 号座/);
  assert.match(lines[2], /退回 30 给 4 号座/);
  assert.match(lines[3], /总投入 200 = 各池合计 170 \+ 未跟注退回 30/);
  assert.match(pots('10,20,30,30', ' ').join('\n'), /边池2.*20 筹码；有资格：3、4 号座[\s\S]*未跟注退回 0/);
});

test('拒绝无法分配的层、非法座号和无效投入', () => {
  for (const [c, f] of [['10,20,20', '2,3'], ['10,20', '2'], ['20,20', '1,2']]) {
    assert.throws(() => pots(c, f), /无人有资格/);
  }
  for (const [c, f] of [['0,0', ''], ['10', ''], ['10,20', '1,1'], ['10,20', '3'], ['10,20', '0'], ['-1,5', ''], ['1.5,2', '']]) {
    assert.throws(() => pots(c, f));
  }
});

test('河牌不放回：概率和底池份额方差', () => {
  const lines = rivers('5', '2');
  assert.match(lines[0], /两次命中：2\/20（10.00%）/);
  assert.match(lines[1], /恰好一次命中：12\/20（60.00%）/);
  assert.match(lines[2], /两次均未命中：6\/20（30.00%）/);
  assert.match(lines[3], /2\/5 个底池/);
  assert.match(lines[4], /发一次 0.240000，发两次 0.090000/);
  assert.match(rivers('2', '1')[4], /发一次 0.250000，发两次 0.000000/);
});

test('零补牌、全是补牌及非法牌数', () => {
  for (const [k, counts] of [['0', [0, 0, 12]], ['4', [12, 0, 0]]]) {
    const lines = rivers('4', k);
    counts.forEach((count, i) => assert.ok(lines[i].includes(`：${count}/12（`)));
    assert.match(lines[4], /发一次 0.000000，发两次 0.000000/);
  }
  for (const [n, k] of [['1', '0'], ['53', '0'], ['4', '5'], ['4', '-1'], ['4', '2.5']]) {
    assert.throws(() => rivers(n, k));
  }
});
