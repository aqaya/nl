import test from 'node:test';
import assert from 'node:assert/strict';
import postflopLab from './wechat/miniprogram/tools/lab-postflop.js';

// Stand-in for the injected parser: these tests need only the calculator file.
function num(raw, label, min = 0, max = 1e9, integer = false) {
  const n = Number(raw);
  if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`无效输入：${label}`);
  }
  return n;
}
const defs = postflopLab({num});
function run(id, overrides = {}) {
  const {fields, run} = defs.find(d => d.id === id);
  return run({...Object.fromEntries(fields.map(([key, , initial]) => [key, initial])), ...overrides});
}

test('four distinct offline tools satisfy the Chinese display contract with raw string defaults', () => {
  assert.deepEqual(defs.map(d => d.id).sort(), ['geometric', 'implied', 'polar', 'semibluff']);
  for (const {id, title, assumption, fields} of defs) {
    assert.match(title, /\p{Script=Han}/u);
    assert.match(assumption, /\p{Script=Han}/u);
    assert.equal(new Set(fields.map(f => f[0])).size, fields.length);
    for (const [key, label, initial] of fields) {
      assert.match(label, /\p{Script=Han}/u);
      assert.equal(typeof initial, 'string');
      for (const bad of ['', '  ', '胡牌', 'Infinity', '-1', '1000000001']) {
        assert.throws(() => run(id, {[key]: bad}), Error, `${id}.${key}: ${bad}`);
      }
    }
    const lines = run(id);
    assert.ok(Array.isArray(lines) && lines.length > 0);
    for (const line of lines) {
      assert.equal(typeof line, 'string');
      assert.match(line, /\p{Script=Han}/u);
      assert.doesNotMatch(line, /NaN|Infinity|undefined/);
    }
  }
});

test('geometric: default half-pot line, rounded bets, one to three streets', () => {
  const [rate, flop, turn, river] = run('geometric');
  assert.match(rate, /50%/);
  assert.match(flop, /翻牌：底池 100，下注 50.*街末底池 200，剩余有效后手 300/);
  assert.match(turn, /转牌：底池 200，下注 100.*街末底池 400，剩余有效后手 200/);
  assert.match(river, /河牌：底池 400，下注 200.*街末底池 800，剩余有效后手 0/);
  const rounded = run('geometric', {stack: '8'});
  assert.deepEqual(rounded.slice(1).map(s => Number(s.match(/下注 (\d+)/)[1])), [3, 3, 2]);
  assert.match(rounded[3], /街末底池 116，剩余有效后手 0/);
  assert.match(run('geometric', {stack: '400', streets: '2'})[0], /100%/);
  const one = run('geometric', {streets: '1'});
  assert.equal(one.length, 2);
  assert.match(one[0], /350%/);
  assert.match(one[1], /河牌：底池 100，下注 350/);
  assert.match(run('geometric', {stack: '1'})[1], /过牌/);
  assert.match(run('geometric', {stack: '0'})[3], /底池 100，剩余有效后手 0/);
  for (const streets of ['0', '4', '2.5']) assert.throws(() => run('geometric', {streets}));
  assert.throws(() => run('geometric', {pot: '0'}));
  assert.throws(() => run('geometric', {stack: '1.5'}));
});

test('semibluff: weighted net EV, pure bluff, break-even call branch and certain outcomes', () => {
  const [called, threshold, ev] = run('semibluff');
  assert.match(called, /被跟注时平均净收益 -20 筹码/);
  assert.match(threshold, /16\.67%/);
  assert.match(ev, /40%.*为 28 筹码/);
  const bluff = run('semibluff', {equity: '0', fold: '0'});
  assert.match(bluff[1], /33\.33%/);
  assert.match(bluff[2], /为 -50 筹码/);
  assert.match(run('semibluff', {equity: '25'})[1], /：0%/);
  assert.match(run('semibluff', {equity: '100', fold: '0'})[2], /为 150 筹码/);
  assert.match(run('semibluff', {equity: '22.5', fold: '100'})[2], /为 100 筹码/);
  for (const invalid of [{equity: '101'}, {fold: '100.1'}, {bet: '0'}, {pot: '0'}]) assert.throws(() => run('semibluff', invalid));
});

test('polar: combination ratio, fraction of entire betting range, and MDF have distinct denominators', () => {
  for (const [bet, ratio, fraction, mdf] of [
    ['50', '50 : 150', '25%', '66.67%'], ['100', '100 : 200', '33.33%', '50%'], ['200', '200 : 300', '40%', '33.33%']
  ]) {
    const lines = run('polar', {bet});
    assert.ok(lines[0].includes(ratio));
    assert.ok(lines[1].includes(fraction));
    assert.ok(lines[2].includes(mdf));
  }
  for (const invalid of [{bet: '0'}, {pot: '0'}]) assert.throws(() => run('polar', invalid));
});

test('implied: conditional opponent payment, including exact price and effective-stack boundaries', () => {
  const [price, required, room] = run('implied');
  assert.match(price, /付 20 筹码.*80 筹码.*20%/);
  assert.match(required, /25 筹码/);
  assert.match(room, /后手 100 筹码：后手足够/);
  assert.match(run('implied', {stack: '25'})[2], /后手足够/);
  assert.match(run('implied', {stack: '24'})[2], /后手不足/);
  assert.match(run('implied', {stack: '0'})[2], /后手不足/);
  for (const hit of ['20', '100']) assert.match(run('implied', {hit, stack: '0'})[1], /额外支付为 0 筹码/);
  assert.match(run('implied', {hit: '0'})[1], /跟注必亏 20 筹码；任何有限后手都无法补足/);
  for (const invalid of [{hit: '100.01'}, {call: '0'}, {call: '81'}, {pot: '0'}]) assert.throws(() => run('implied', invalid));
});
