import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(new URL('./wechat/miniprogram/tools/lab-tournament.js', import.meta.url));
const tools = require('./lab-tournament')(require('./lab-input'));
function run(id, patch = {}) {
  const tool = tools.find(t => t.id === id);
  return tool.run({...Object.fromEntries(tool.fields.map(([key, , initial]) => [key, initial])), ...patch});
}
const icm = (stacks, payouts) => run('icm', {stacks, payouts});
const points = values => [...values.map((x, i) => `席位 ${i + 1}：${x} 训练分`), `合计：${values.reduce((a, b) => a + b)} 训练分`];
const call = patch => run('icm-call', {stacks: '10,10,10', payouts: '60,30,12', hero: '1', villain: '2', stake: '10', ...patch});
const invalid = f => assert.throws(f, /[㐀-鿿]/);

test('三个独立工具具有约定的字段，默认输入均可运行', () => {
  assert.deepEqual(tools.map(t => t.id), ['icm','icm-call','orbit']);
  for (const {id, title, assumption, fields} of tools) {
    assert.match(title, /[㐀-鿿]/); assert.ok(assumption);
    assert.equal(new Set(fields.map(f => f[0])).size, fields.length);
    for (const f of fields) {
      assert.equal(f.length, 3); assert.ok(f.every(x => typeof x === 'string'));
      assert.match(f[1], /[㐀-鿿]/);
    }
    assert.ok(run(id).every(x => typeof x === 'string' && !/NaN|Infinity/.test(x)));
  }
});

test('ICM：按名次条件概率手算，座位交换、筹码尺度及末名零分等价', () => {
  // 一号：60*(3/6) + 30*((2/6)*(3/4) + (1/6)*(3/5)) = 40.5。
  assert.deepEqual(icm('3,2,1', '60,30'), points([40.5,32,17.5]));
  assert.deepEqual(icm('10,30,20', '60,30,0'), points([17.5,40.5,32]));
  assert.deepEqual(icm('1,3', '20.5,0.5'), points([5.5,15.5]));
});

test('ICM：九个席位、并列奖金和全零奖金', () => {
  assert.deepEqual(icm(Array(9).fill(1).join(','), '60,30,9'), points(Array(9).fill(11)));
  assert.deepEqual(icm('1,3,100', '7,7,7'), points([7,7,7]));
  assert.deepEqual(icm('1,2', '0'), points([0,0]));
});

test('ICM：拒绝无效的筹码或名次训练分', () => {
  for (const s of ['', '1', '1,0', '1,-1', '1,1.5', '2,1000000001', Array(10).fill(1).join(',')]) invalid(() => icm(s, '60'));
  for (const p of ['', '10,20', '10,5,1', '2,-1', '1000000001', 'abc']) invalid(() => icm('3,2', p));
});

test('跟注：输赢均有人出局，末名保底不丢失，ICM 与筹码门槛不同', () => {
  // 三方等筹码：弃牌得 34；赢后 2:1 单挑得 50；输得 12。
  // 无差异胜率 (34-12)/(50-12) = 11/19，而不是 1/2。
  assert.deepEqual(call({}), ['弃牌基线：34 训练分','跟注赢：50 训练分','跟注输：12 训练分',
    '筹码跟注门槛：50%（投入一份，争取两份）','ICM 盈亏平衡胜率：57.894737%','风险溢价：7.894737 个百分点']);
  assert.deepEqual(call({payouts:'48,18'}).slice(3), call({}).slice(3));
});

test('跟注：不等额栈的部分转移，冠军独得时门槛等于筹码价格', () => {
  const r = call({stacks:'5,2,3', payouts:'100', hero:'3', villain:'1', stake:'1'});
  assert.deepEqual(r.slice(0,3), ['弃牌基线：30 训练分','跟注赢：40 训练分','跟注输：20 训练分']);
  assert.deepEqual(r.slice(-2), ['ICM 盈亏平衡胜率：50%','风险溢价：0 个百分点']);
  assert.deepEqual(call({stacks:'3,5', payouts:'80,20', stake:'3'}).slice(-2), r.slice(-2));
});

test('跟注：平奖无唯一门槛；校验双方席位、匹配筹码上限与非零 stake', () => {
  for (const payouts of ['1,1,1', '0']) {
    const r = call({payouts}); assert.match(r[4], /无唯一/); assert.match(r[5], /不适用/);
  }
  for (const patch of [{villain:'1'}, {hero:'0'}, {villain:'4'}, {hero:'1.5'}, {stake:'0'}, {stake:'11'}, {stake:''}]) invalid(() => call(patch));
  invalid(() => call({stacks:'10,2,10', stake:'3'}));
});

test('盲注：六人逐手前注与等额每圈大盲前注等价；下级按同一筹码重算', () => {
  const r = run('orbit', {stack:'3150', nowAnte:'10', nowBBA:'0', nextAnte:'0', nextBBA:'180'});
  assert.deepEqual(r, ['当前每圈成本：360 训练筹码；M：8.75 圈','下级每圈成本：630 训练筹码；M：5 圈','下级每圈成本变化：75%（相对当前）']);
  assert.deepEqual(run('orbit', {stack:'3150', nowAnte:'0', nowBBA:'60', nextAnte:'30', nextBBA:'0'}), r);
  assert.deepEqual(run('orbit', {stack:'1500', seats:'2', nowAnte:'0', nowBBA:'0', nextSB:'100', nextBB:'200', nextBBA:'0'}),
    ['当前每圈成本：300 训练筹码；M：5 圈','下级每圈成本：300 训练筹码；M：5 圈','下级每圈成本变化：0%（相对当前）']);
});

test('盲注：拒绝无效人数、筹码或盲注结构', () => {
  for (const patch of [{seats:'1'}, {seats:'10'}, {seats:'2.5'}, {stack:'0'}, {nowBB:'0'}, {nextSB:'301'}, {nowAnte:'-1'}, {nextBBA:'1000000001'}]) invalid(() => run('orbit', patch));
});
