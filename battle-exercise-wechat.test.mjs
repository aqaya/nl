import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const root = new URL('./wechat/miniprogram/',import.meta.url);
const source = p => readFileSync(new URL(p,root),'utf8');
const path = 'exercise/pages/table/index', req = createRequire(new URL(path+'.js',root));
const event = dataset => ({currentTarget:{dataset}});
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function fixture() {
  const f = {tag:'alice',calls:[],db:new Map(),phase:'hero',version:1};
  const wx = {getStorageSync:k => structuredClone(f.db.get(k)),setStorageSync:(k,v) => f.db.set(k,structuredClone(v)),
    removeStorageSync:k => f.db.delete(k),showModal:o => { f.confirm = () => o.success({confirm:true}); }};
  f.response = (id,phase=f.phase,version=f.version) => ({id,phase,version,hero:'btn',villain:'bb',
    seats:req('../../view').positions[f.seats || 6].map(pos => ({pos,stack:90,paid:2,folded:!['btn','bb'].includes(pos)})),
    heroCards:['As','Qd'],board:['2c','3h','4d'],street:'flop',pot:20,actions:[{street:'preflop',pos:'bb',action:'call',amount:2}],
    legal:{actions:['call','raise','allin'],call:3,min:7,max:90},result:'结果',feedback:'点评 A♦'});
  const svc = {session:async()=>f.tag,hasSession:()=>!!f.tag,currentTag:()=>f.tag,api:async(route,body,tag) => {
    const verb = route.replace(/^exercise-/, ''); assert.equal(route,'exercise-'+verb);
    f.calls.push({route,body:structuredClone(body),tag});
    if (f.hook) return f.hook(verb,body);
    return f.response(body.id);
  }};
  f.page = () => {
    let p; new Function('Page','require','wx',source(path+'.js'))(x=>{p=x;},s=>s.endsWith('/service') ? svc : req(s),wx);
    p.setData = function(d) {Object.assign(this.data,d);}; p.onLoad(); return p;
  };
  return f;
}

test('exercise is a main tab with only a lightweight native launcher and a dedicated subpackage',()=>{
  const app = JSON.parse(source('app.json')), tab = app.tabBar.list.find(x=>x.text==='专项练习');
  assert.ok(app.pages.includes(tab.pagePath)); assert.ok(app.tabBar.list.length<=5);
  assert.ok(app.subpackages.some(p=>p.root==='exercise' && p.pages.includes('pages/table/index')));
  const entryRequire = createRequire(new URL(tab.pagePath+'.js',root));
  let page,nav; new Function('Page','wx','require',source(tab.pagePath+'.js'))(p=>{page=p;},{navigateTo:o=>{nav=o;}},entryRequire);
  page.setData = d=>Object.assign(page.data,d); page.enter(); assert.equal(nav.url,'/'+path);
  nav.fail(); nav.complete(); assert.ok(page.data.error); page.enter(); assert.ok(page.data.opening);
});

test('entry and setup never deal; both real seat layouts, exclusions, pills and filters drive the start payload',async()=>{
  const f=fixture(), p=f.page(), choose=(key,value)=>p.choose(event({key,value})); await p.onShow();
  assert.equal(p.data.table.length,6); choose('seats','9'); choose('hero','utg1'); choose('villain','utg1');
  assert.equal(p.data.config.villain,'random'); choose('seats','6'); assert.match(p.data.error,/位置/); assert.equal(p.data.config.seats,9);
  choose('villain','bb');choose('mode','play'); choose('street','river'); choose('stack','200'); choose('pot','squeeze');
  assert.equal(p.data.table.length,9); assert.equal(p.data.table.find(s=>s.pos==='bb').stack,199);
  assert.deepEqual(p.data.groups.find(g=>g.key==='pot').items.map(i=>i.value),['random','srp','3bet','4bet','squeeze']);
  assert.deepEqual(f.calls,[]); f.seats=9; await p.start();
  const [{route,body,tag}]=f.calls; assert.equal(tag,'alice');assert.equal(route,'exercise-start');
  assert.match(body.id,idPattern);assert.match(body.requestId,idPattern);assert.notEqual(body.requestId,body.id);
  assert.deepEqual(body.config,{seats:9,hero:'utg1',villain:'bb',mode:'play',stack:200,street:'river',pot:'squeeze'});
  assert.equal(p.data.hand.feedback.length,0);assert.deepEqual(p.data.hand.cards.map(c=>c.tone),['black','red']);
});

test('single decision, amount validation, one explicit review call, then a fresh question with the same filters',async()=>{
  const f=fixture(),p=f.page();await p.onShow();await p.start();const id=f.calls[0].body.id;
  await p.act(event({action:'fold'}));p.amount({detail:{value:'6'}});await p.act(event({action:'raise'}));assert.equal(f.calls.length,1);
  p.amount({detail:{value:'7.5'}});f.phase='review';f.version++;await p.act(event({action:'raise'}));
  assert.deepEqual(f.calls[1],{route:'exercise-act',tag:'alice',body:{id,version:1,action:'raise',amount:7.5,requestId:f.calls[1].body.requestId}});
  assert.equal(p.data.hand.phase,'review');assert.deepEqual(p.data.hand.feedback,[]);await p.act(event({action:'call'}));await p.start();assert.equal(f.calls.length,2);
  f.phase='done';f.version++;await p.next();assert.equal(f.calls[2].body.version,2);assert.equal(p.data.hand.feedback[0].text,'点评 ');
  assert.equal(f.db.size,0);f.phase='hero';await p.start();assert.notEqual(f.calls[3].body.id,id);assert.deepEqual(f.calls[3].body.config,f.calls[0].body.config);
});

test('network retries keep UUIDs; re-entry reads only; reconcile a lost successful reply and keep same-version work',async()=>{
  const f=fixture(),p=f.page();await p.onShow();f.hook=()=>{throw Error('timeout');};await p.start();assert.match(p.data.error,/超时/);
  const id=f.calls[0].body.id;p.onUnload();const q=f.page();f.hook=()=>{throw Object.assign(Error('missing'),{status:404,retry:'restart'});};await q.onShow();
  assert.deepEqual(f.calls.map(c=>c.route),['exercise-start','exercise-get']);f.hook=null;await q.retry();assert.deepEqual(f.calls[0],f.calls[2]);
  f.hook=()=>{throw Error('断线');};await q.act(event({action:'call'}));q.onHide();f.hook=null;await q.onShow();assert.equal(q.data.retryKind,'pending');
  f.phase='opponent';f.version++;await q.retry();assert.deepEqual(f.calls[3],f.calls[5]);assert.equal(q.data.hand.phase,'opponent');
  f.hook=()=>{throw Error('响应丢失');};await q.next();q.onHide();f.hook=null;f.phase='hero';f.version++;await q.onShow();
  assert.deepEqual(f.calls.at(-1),{route:'exercise-get',body:{id},tag:'alice'});assert.equal(q.data.retryKind,'');assert.equal(q.data.hand.phase,'hero');
});

test('stale or double-tapped work cannot resurrect an abandoned hand or cross accounts',async()=>{
  const f=fixture(),p=f.page();await p.onShow();let finish;f.hook=(_,b)=>new Promise(ok=>{finish=()=>ok(f.response(b.id));});
  const a=p.start();p.start();assert.equal(f.calls.length,1);p.abandon();assert.equal(f.db.size,1);f.confirm();finish();await a;
  assert.equal(f.db.size,0);assert.equal(p.data.active,false);assert.equal(p.data.hand,null);
  const b=p.start();p.onHide();f.tag='bob';await p.onShow();finish();await b;assert.equal(p.data.hand,null);assert.equal(f.db.size,1);
  f.tag='alice';f.hook=null;p.onHide();await p.onShow();assert.equal(p.data.hand.phase,'hero');
  f.hook=(_,body)=>new Promise(ok=>{finish=()=>ok(f.response(body.id,'done',2));});const c=p.act(event({action:'allin'}));f.tag='bob';finish();await c;
  assert.equal(p.data.hand,null);assert.equal(p.data.retryKind,'connect');assert.equal(f.db.size,1);assert.ok(f.calls.every(c=>c.tag==='alice'));
});

test('a stale snapshot or mismatched exercise ID never replaces the active decision',async()=>{
  const f=fixture(),p=f.page();f.version=3;await p.onShow();await p.start();const id=f.calls[0].body.id;
  f.hook=()=>f.response(id,'review',2);await p.act(event({action:'call'}));assert.equal(p.data.hand.phase,'hero');assert.equal(p.data.retryKind,'get');
  f.hook=()=>f.response('another-id','done',4);await p.retry();assert.equal(p.data.hand.phase,'hero');assert.equal(f.db.size,1);
  f.hook=null;await p.retry();assert.equal(p.data.retryKind,'pending');assert.equal(p.state.version,3);
});

test('confirmed rejection allows an explicit fresh operation, version conflicts read only, guests remain local',async()=>{
  const f=fixture(),p=f.page();f.tag='';await p.onShow();assert.equal(p.data.guest,true);assert.equal(f.calls.length,0);
  f.tag='alice';await p.onShow();f.hook=()=>{throw Object.assign(Error('quota'),{status:429,retry:'new'});};await p.start();assert.match(p.data.error,/额度/);
  f.hook=null;await p.retry();assert.equal(f.calls[0].body.id,f.calls[1].body.id);assert.notEqual(f.calls[0].body.requestId,f.calls[1].body.requestId);
  f.hook=()=>{throw Object.assign(Error('版本过期'),{status:409,retry:'get'});};await p.act(event({action:'call'}));assert.equal(p.data.retryKind,'get');
  f.phase='review';f.version++;f.hook=null;await p.retry();assert.equal(f.calls.at(-1).route,'exercise-get');assert.equal(p.data.hand.phase,'review');
});
