import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const root = new URL('./wechat/miniprogram/', import.meta.url);
const entry = 'pages/exercise/index', drill = 'exercise/pages/rfi/index';
const read = path => readFileSync(new URL(path, root), 'utf8');
const event = dataset => ({currentTarget:{dataset}});
const offline = new Proxy({}, {get:(_, key) => assert.fail(`Unexpected wx.${String(key)}`)});
function page(path, require, wx = offline) {
  let p;
  new Function('Page', 'require', 'wx', read(path + '.js'))(definition => { p = definition; }, require, wx);
  p.setData = data => Object.assign(p.data, structuredClone(data));
  return p;
}

test('专项练习按钮打开已注册的离线分包页面', () => {
  const app = JSON.parse(read('app.json'));
  assert.ok(app.subpackages.some(p => p.root === 'exercise' && p.pages.includes('pages/rfi/index')));
  const route = read(entry + '.wxml').match(/<button[^>]*bindtap="(\w+)"[^>]*>翻前开池盲练/);
  assert.ok(route);
  const calls = [];
  const p = page(entry, createRequire(new URL(entry + '.js', root)), {navigateTo:({url}) => calls.push(url)});
  p[route[1]]();
  assert.deepEqual(calls, ['/' + drill]);
});

function fixture(wx = {getStorageSync:() => undefined, setStorageSync() {}}) {
  const starts = [], answers = [];
  const load = createRequire(new URL(drill + '.js', root));
  const api = load('../../rfi-drill');
  const p = page(drill, name => {
    if (name !== '../../rfi-drill') return load(name);
    return {...api,
      startRfiRound(seats, depth, ...args) { starts.push([seats, depth]); return api.startRfiRound(seats, depth, ...args); },
      answerRfi(round, open) { answers.push(open); api.answerRfi(round, open); }
    };
  }, wx);
  p.onLoad();
  return {p, starts, answers};
}

test('进页立即开始，只有更换有效桌型或深度才清空本轮', () => {
  const {p, starts} = fixture();
  assert.deepEqual(starts, [[6,100]]);
  p.answer(event({action:'open'}));
  for (const [key, value] of [['depth','100'], ['seats',8], ['other',150]]) p.choose(event({key, value}));
  assert.equal(p.data.view.phase, 'feedback');
  for (const [key, value] of [['depth','150'], ['seats','9'], ['depth','200'], ['seats','6']]) {
    p.choose(event({key, value}));
    assert.equal(p.data.view.number, 1);
    assert.equal(p.data.view.phase, 'question');
    assert.equal(p.data.view.correct, 0);
  }
  assert.deepEqual(starts, [[6,100],[6,150],[9,150],[9,200],[6,200]]);
});

test('仅绑定投影；提交、反馈、末题结算、错题重练和新一轮无需联网', () => {
  const {p, starts, answers} = fixture();
  const answer = action => p.answer(event({action}));
  p.next(); p.retry(); p.restart(); answer('invalid');
  const misses = [], stats = new Map();
  for (let i = 1; i <= 10; i++) {
    const {view} = p.data;
    assert.equal(view.number, i);
    assert.equal(view.phase, 'question');
    assert.equal(view.feedback, '');
    assert.doesNotMatch(JSON.stringify(p.data), /"(?:questions|answers|open)":/);
    answer('fold'); answer('open'); // The second tap must be ignored.
    const miss = p.data.view.wrong > view.wrong;
    if (miss) misses.push([view.seatLabel, view.hand]);
    const row = stats.get(view.seatLabel) || {seatLabel:view.seatLabel, total:0, correct:0};
    row.total++; if (!miss) row.correct++; stats.set(view.seatLabel, row);
    assert.ok(p.data.view.feedback);
    assert.equal(p.data.view.phase, i === 10 ? 'done' : 'feedback');
    p.next(); p.next();
  }
  assert.deepEqual(answers, Array(10).fill(false));
  assert.deepEqual(new Map(p.data.view.positions.map(row => [row.seatLabel, row])), stats);
  assert.ok(misses.length);
  p.retry();
  assert.equal(p.data.view.retryOnly, true);
  assert.equal(p.data.view.total, misses.length);
  const retried = [];
  for (let i = 0; i < misses.length; i++) {
    retried.push([p.data.view.seatLabel, p.data.view.hand]);
    answer('open'); p.next();
  }
  assert.deepEqual(retried.sort(), misses.sort());
  assert.equal(p.data.view.wrong, 0);
  p.retry();
  assert.equal(p.data.view.phase, 'done');
  p.restart();
  assert.equal(p.data.view.retryOnly, false);
  assert.equal(p.data.view.phase, 'question');
  assert.deepEqual(starts, [[6,100],[6,100]]);
});

test('五题定点练习可续答、筛错、回看成绩；恢复结算和重练不会重复入榜', () => {
  let value;
  const wx = {getStorageSync:() => structuredClone(value), setStorageSync:(_,v) => { value = structuredClone(v); }};
  let {p} = fixture(wx);
  p.choose(event({key:'count',value:'5'}));
  p.choosePosition({detail:{value:String(p.data.positions.indexOf('btn'))}});
  assert.equal(p.data.view.total, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(p.round.questions[i].seat, 'btn');
    const expected = p.round.questions[i].open;
    p.answer(event({action:(i === 1 ? !expected : expected) ? 'open' : 'fold'}));
    if (i === 2) {
      const restored = fixture(wx);
      assert.deepEqual(restored.starts, []);
      assert.deepEqual(restored.p.data.view, p.data.view);
      assert.equal(restored.p.data.report.answered, 3);
      p = restored.p;
    }
    p.next();
  }
  assert.equal(p.data.report.accuracy, 80);
  assert.equal(p.data.report.bestStreak, 3);
  assert.equal(p.data.scores[0].seat, 'btn');
  p.toggleReview(event({mode:'wrong'})); assert.equal(p.data.review, 'wrong');
  p.toggleReview(event({mode:'all'})); assert.equal(p.data.review, 'all');
  p.toggleHistory(); assert.equal(p.data.showHistory, true);
  p = fixture(wx).p;
  assert.equal(p.data.scores.length, 1);
  p.retry(); assert.equal(p.data.view.total, 1);
  p.answer(event({action:p.round.questions[0].open ? 'open' : 'fold'}));
  assert.equal(p.data.scores.length, 1); p.restart();
  assert.equal(p.data.seat, 'btn'); assert.equal(p.data.view.total, 5);
});

test('切回六人桌自动移除无效位置；存储不可用也可继续答题', () => {
  const {p} = fixture({getStorageSync(){throw Error();},setStorageSync(){throw Error();}});
  p.choose(event({key:'seats',value:9}));
  p.choosePosition({detail:{value:p.data.positions.indexOf('utg1')}});
  assert.equal(p.data.seat, 'utg1');
  p.choose(event({key:'seats',value:6}));
  assert.equal(p.data.seat, ''); assert.equal(p.data.saved, false);
  p.answer(event({action:'open'})); assert.equal(p.data.report.answered, 1);
});
