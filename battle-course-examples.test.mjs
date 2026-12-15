import test from 'node:test';
import assert from 'node:assert/strict';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';
import lesson from './wechat/cloudfunctions/poker/lib/course-examples.js';

const {examples} = lesson;
const hand = (heroCards, board, extra = {}) => ({heroCards:heroCards.split(' '), board:board.split(' '), open:2.5, menus:[[33,75]], ...extra});
const questions = [null,
  hand('Ah Qd','Js 7c 2d Ac'), hand('Ac Kd','As 7h 2c'), hand('As Jd','Ks 9c 3s 5h 2s'),
  hand('Ks Qc','Kd 8s 6s 2c 2d',{range:['88','66','T9s'],wager:50,menus:[]}),
  hand('Jh Th','Qh 9h 4c'), hand('Ac As','9h 8h 7d',{threeBet:10,depth:300}),
  hand('Kd Jd','Ks 8c 4h 2d Tc',{samples:32,folds:4}),
  hand('Kh Jh','Kd 8c 4h 9h Jc',{open:2,menus:[[33,65],[45,80],[40,90]]}),
];
function completed(stage, answers = [0], q = questions[stage]) {
  const s = course.deal({stage,anchor:q.heroCards[0]},JSON.stringify(q));
  for (const amount of answers) {
    assert.deepEqual(examples(s), []);
    course.act(s,{action:'answer',amount});
  }
  assert.deepEqual(examples(s), []); // Submitted, but review not completed yet.
  return course.review(s,JSON.stringify({solutions:answers.map(() => ({recommended:Number(s.math?.edge > 0),explanation:'依据',comparison:'比较',takeaway:'要点'}))}));
}
function pair(s) {
  const before = JSON.stringify(s), result = examples(s);
  assert.ok(Array.isArray(result)); assert.equal(result.length,2);
  for (const text of result) { assert.equal(typeof text,'string'); assert.match(text,/\p{Script=Han}/u); assert.doesNotMatch(text,/undefined|NaN|Infinity/); }
  assert.notEqual(result[0],result[1]); assert.deepEqual(examples(s),result);
  assert.equal(JSON.stringify(s),before);
  return result;
}

for (const [stage, first, second] of [
  [1,/Js 7c 2d 后发 Ac.*Ah Qd 是一对/,/只换转牌.*三条/],
  [2,/Ac Kd 在 As 7h 2c.*跟 33%.*75% 弃牌/,/只收紧.*33%.*过牌/],
  [3,/拿着 As，BB 不可能有 As Qs/,/把 As 换成 A[hdc].*As Qs 回到/],
  [5,/BB、CO.*60%.*20%.*12%/,/只改 CO.*95%.*57%.*诈唬/],
  [6,/300 BB.*3bet 到 10 BB.*21.5 BB.*290 BB/,/100 BB.*21.5 BB.*90 BB/],
  [7,/32 次中弃 4 次.*12.5%.*减少/,/32 次中弃 28 次.*87.5%.*考虑诈唬/],
]) test(`阶段 ${stage}：完成后用本题条件做对照`, () => {
  const [a,b] = pair(completed(stage)); assert.match(a,first); assert.match(b,second);
});

test('阶段 4：扣除已知牌的具体组合，范围固定时只改价格即跨过盈亏线', () => {
  const [a,b] = pair(completed(4));
  assert.match(a,/88、66、T9s.*等频.*赢 4 组（如 9([shdc]) T\1）.*输 6 组.*平 0 组/);
  assert.match(a,/底池 11.1 BB，跟注 5.6 BB 需 25.11%.*40%.*3.32 BB，跟注优于弃牌/);
  assert.match(b,/只改下注价格.*跟注 23.2 BB.*40%.*-0.2 BB，弃牌优于跟注/);
});

test('阶段 4：平局计半；若任何价格都可跟，不捏造弃牌价', () => {
  const q = questions[4];
  const withTies = completed(4,[0],{...q,range:[...q.range,'KQo']});
  assert.match(pair(withTies)[0],/平 5 组.*权益 43.33%/);
  const high = completed(4,[0],hand('As Kh','Kd 9c 4h 2s Jd',{menus:[],range:['JJ','AQo'],wager:75}));
  const [a,b] = pair(high); assert.match(a,/跟注优于弃牌/); assert.match(b,/价格不动.*只改下注范围.*权益 0%.*弃牌优于跟注/);
});

test('阶段 8：同一手牌的转牌选择决定实际河牌行动、底池和价格', () => {
  const [lead,vsLead] = pair(completed(8,[1,1,0,2]));
  assert.match(lead,/转牌过回，Jc.*Kh Jh 是两对.*向 9.1 BB 领打 4.6 BB.*弃牌/);
  assert.match(vsLead,/仍面对这笔领打.*25.14%.*跟注/);
  const [checked,vsCheck] = pair(completed(8,[1,1,2,2]));
  assert.match(checked,/转牌下注被跟，Jc.*Kh Jh 是两对.*河牌 BB 过牌，底池 23.7 BB.*跟 9.5 BB/);
  assert.match(vsCheck,/仍是 BB 过牌.*过牌摊牌/);
});

test('阶段 8：公共牌锁定平局时，不虚构可抓的诈唬或较差支付牌', () => {
  const q = {...questions[8],heroCards:['4d','5d'],board:['As','Ks','Qs','Js','Ts']};
  for (const [turn,action] of [[0,'加注'],[1,'下注']]) {
    const [a,b] = pair(completed(8,[0,0,turn,0],q));
    assert.match(a,/双方只能平分/); assert.ok(b.includes(`可以${action}争取整个底池`));
  }
});
