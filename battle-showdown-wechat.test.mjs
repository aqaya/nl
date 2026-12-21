import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const root = new URL('./wechat/miniprogram/', import.meta.url);
const path = 'tools/pages/showdown/index';
const read = file => readFileSync(new URL(file, root), 'utf8');
const localRequire = createRequire(new URL(path+'.js', root));
const event = dataset => ({currentTarget:{dataset}});
const deck = [...'shdc'].flatMap(s => [...'AKQJT98765432'].map(r => r+s));
// Predictable groups and a long-running iterator let the controller tests exercise
// replacement, progress and stale callbacks without relying on randomness or wall time.
function fixture() {
  return {
    exactChoices(slots, i) { return deck.map(card => ({card, label:card, red:/[hd]$/.test(card), selected:slots[i] === card, disabled:slots.some((v,j) => j !== i && v === card)})); },
    exactNextSlot:localRequire('../../reference').exactNextSlot,
    randomExactGroup(slots, start, count) {
      const next = slots.slice(); next.fill('', start, start === 4 ? 9 : start+2);
      next.splice(start, count, ...deck.filter(c => !next.includes(c)).slice(0,count)); return next;
    },
    exactDeal(slots) { const board = slots.slice(4).filter(Boolean); return slots.slice(0,4).every(Boolean) && board.length >= 3 ? {hero:slots.slice(0,2), villain:slots.slice(2,4), board} : null; },
    *exactShowdown() { for (let i=1; i<=990; i++) yield i/990; return {wins:495,ties:198,losses:297,total:990}; }
  };
}
function mount(ref = fixture()) {
  let p, id = 0;
  const timers = new Map();
  new Function('Page','require','setTimeout','clearTimeout',read(path+'.js'))(def => { p=def; }, name => name === '../../reference' ? ref : localRequire(name), fn => { timers.set(++id,fn); return id; }, key => timers.delete(key));
  p.setData = patch => Object.assign(p.data,patch);
  p.onLoad?.(); p.onShow?.();
  const tick = () => { const [key,fn] = timers.entries().next().value; timers.delete(key); fn(); };
  const finish = () => { for (let i=0; timers.size; i++) { assert.ok(i<2000); tick(); } };
  const open = index => p.openSlot(event({index}));
  const pick = card => p.pickCard(event({card}));
  const select = (index,card) => { open(index); pick(card); p.confirmPicker(); };
  const random = (start,count) => p.randomGroup(event({start,count}));
  return {p,timers,tick,finish,open,pick,select,random};
}

test('工具列表在范围胜率旁展示精算，点击进入已注册页面', () => {
  assert.ok(JSON.parse(read('app.json')).subpackages.find(v => v.root === 'tools').pages.includes('pages/showdown/index'));
  const entry='pages/toolbox/index';
  assert.doesNotMatch(read(entry+'.wxml'),/bindtap="openShowdown"/);
  const [,handler] = read(entry+'.wxml').match(/<button wx:for="{{group.tools}}"[^>]*bindtap="(\w+)"/);
  let url, page;
  new Function('Page','require','wx',read(entry+'.js'))(def => {page=def;},createRequire(new URL(entry+'.js',root)),{navigateTo:args => {url=args.url;}});
  const {tools} = page.data.groups.find(g=>g.title==='赔率与胜率');
  assert.deepEqual(tools[tools.findIndex(t => t.id === 'equity')+1],{id:'showdown',title:'双手牌胜率精算',group:'赔率与胜率'});
  page[handler](event({id:'showdown'})); assert.equal(url,'/'+path);
});

for (const n of [3,4,5]) test(`同一弹窗选双方底牌和 ${n} 张公共牌，完成才生效`, () => {
  const {p,open,pick} = mount(); open(0);
  const empty = Array(9).fill('');
  for (let i=0;i<4+n;i++) {
    assert.equal(p.data.active,i); pick(deck[i]);
    assert.equal(p.data.active,Math.min(i+1,8));
    assert.deepEqual(p.data.draft.slice(0,i+1),deck.slice(0,i+1));
    assert.deepEqual(p.data.slots,empty); assert.equal(p.data.ready,false);
  }
  const cards = deck.slice(0,4+n).concat(empty.slice(4+n));
  p.confirmPicker(); assert.equal(p.data.active,-1);
  assert.deepEqual(p.data.slots,cards); assert.equal(p.data.ready,true);
});

test('九个牌位共享草稿占牌状态，支持改位、清空和循环补空位', () => {
  const {p,open,pick,select,timers} = mount();
  for (const [,handler] of read(path+'.wxml').matchAll(/bindtap="(\w+)"/g)) assert.equal(typeof p[handler],'function',handler);
  assert.deepEqual(p.data.groups.map(g => g.positions),[[0,1],[2,3],[4,5,6,7,8]]);
  assert.deepEqual(p.data.slots,Array(9).fill(''));
  p.calculate(); assert.equal(timers.size,0);
  for (let i=0;i<9;i++) { select(i,deck[i]); assert.equal(p.data.slots[i],deck[i]); }
  open(3);
  const choices = p.data.suits.flatMap(s => s.cards);
  assert.deepEqual(choices.map(c => c.card),deck);
  assert.equal(choices.filter(c => c.disabled).length,8);
  assert.ok(choices.find(c => c.card === deck[3]).selected);
  pick(deck[0]); assert.equal(p.data.active,3); assert.equal(p.data.draft[3],deck[3]);
  pick('2c'); assert.equal(p.data.active,3); assert.equal(p.data.draft[3],'2c');
  open(0); p.clearSlot(); assert.equal(p.data.draft[0],''); assert.equal(p.data.active,0);
  open(8); pick(deck[3]); assert.equal(p.data.active,0);
  pick(deck[3]); assert.equal(p.data.active,0); assert.equal(p.data.draft[0],'');
  assert.deepEqual(p.data.slots,deck.slice(0,9));
  p.confirmPicker(); assert.equal(p.data.slots[0],''); assert.equal(p.data.slots[3],'2c'); assert.equal(p.data.slots[8],deck[3]);
  assert.equal(p.data.ready,false);
  p.calculate(); assert.equal(timers.size,0);
});

test('双方各两张、公共牌 3/4/5 张可算；分片输出权益并在改牌后作废', () => {
  const {p,random,tick,finish,timers,open} = mount();
  random(0,2); random(2,2); const hands=p.data.slots.slice(0,4);
  assert.equal(p.data.ready,false);
  for (const n of [5,4,3]) { random(4,n); assert.deepEqual(p.data.slots.slice(0,4),hands); assert.equal(p.data.slots.slice(4).filter(Boolean).length,n); assert.equal(p.data.ready,true); }
  p.calculate(); p.calculate(); assert.equal(timers.size,1);
  tick(); assert.ok(p.data.busy); assert.ok(p.data.progress>0 && p.data.progress<100); finish();
  const result = {wins:495,ties:198,losses:297,total:990,heroWin:'50.00%',villainWin:'30.00%',tieRate:'20.00%',equity:'60.00%'};
  assert.deepEqual(p.data.result,result);
  const slots = p.data.slots.slice();
  for (const discard of ['cancelPicker','onHide']) {
    open(6); p.clearSlot(); p[discard](); p.confirmPicker();
    assert.equal(p.data.active,-1); assert.deepEqual(p.data.slots,slots); assert.deepEqual(p.data.result,result);
  }
  open(6); p.clearSlot(); p.pickCard(event({card:slots[6]})); p.confirmPicker(); assert.deepEqual(p.data.result,result);
  open(6); p.clearSlot(); assert.deepEqual(p.data.result,result); p.confirmPicker();
  assert.equal(p.data.result,null); assert.equal(p.data.ready,false);
  p.calculate(); assert.equal(timers.size,0);
});

for (const reason of ['edit','onHide','onUnload']) test(`取消分片并忽略已取出的旧回调：${reason}`, () => {
  const {p,random,timers,tick,select,finish} = mount(); random(0,2); random(2,2); random(4,3);
  p.calculate(); tick(); const stale = [...timers.values()][0];
  if (reason==='edit') select(0,'2c'); else p[reason]();
  assert.equal(timers.size,0); const before = structuredClone(p.data); stale();
  assert.deepEqual(p.data,before); assert.equal(timers.size,0);
  if (reason!=='onUnload') { p.onShow?.(); p.calculate(); finish(); assert.equal(p.data.result.total,990); }
});

test('真实枚举器：翻牌、转牌和河牌分别枚举 990、44、1 种，已成皇家同花顺全胜', () => {
  const {p,select,finish} = mount({...fixture(),exactShowdown:localRequire('../../reference').exactShowdown});
  ['As','Ks','Ah','Kh','Qs','Js','Ts','5c','6d'].forEach((card,index) => {
    select(index,card);
    if (index < 6) return;
    p.calculate(); finish();
    const total = [990,44,1][index-6];
    assert.equal(p.data.result.total,total); assert.equal(p.data.result.wins,total); assert.equal(p.data.result.equity,'100.00%');
  });
});

test('真实共享接口：皇家同花顺公共牌必平，我方权益 50%', () => {
  const {p,select,finish} = mount(localRequire('../../reference'));
  ['2h','3h','4d','5d','As','Ks','Qs','Js','Ts'].forEach((card,index) => select(index,card));
  p.calculate(); finish();
  assert.deepEqual(p.data.result,{wins:0,ties:1,losses:0,total:1,heroWin:'0.00%',villainWin:'0.00%',tieRate:'100.00%',equity:'50.00%'});
});
