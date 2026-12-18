import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createWorkbench} from './wechat/miniprogram/tools/range-builder-workbench.js';

const start = () => { const w = createWorkbench(); w.start(7); return w; };
const fold = [{action:'fold',pct:100}];

test('same scenario and weights in the single-file PC app, native page and reproducible build',()=>{
  execFileSync(process.execPath,['wechat/build-range-builder.mjs','--check']);
  const html = readFileSync(new URL('./poker-range-analyzer.html',import.meta.url),'utf8');
  const {RB} = runInNewContext(html.split('// BEGIN RANGE BUILDER SHARED\n')[1].split('// END RANGE BUILDER SHARED')[0]+';window',{window:{}});
  const local=start(), pc=RB.createWorkbench(); pc.start(7);
  assert.equal(JSON.stringify(pc.scene),JSON.stringify(local.scene));
  assert.equal(JSON.stringify(pc.rows),JSON.stringify(local.rows));
  assert.equal(local.rows.length,169);
});

test('atomic batch allocation; incomplete and stale reviews cannot be applied to another answer',()=>{
  const w=start(); assert.throws(()=>w.request('review'));
  w.apply('*',fold); assert.equal(w.stats().complete,true);
  const before=JSON.stringify(w.allocation); assert.throws(()=>w.apply('AA',[{action:'fold',pct:101}]));
  assert.equal(JSON.stringify(w.allocation),before);
  const a=w.request('review'), b=w.request('review'); assert.equal(a.payload.requestId,b.payload.requestId);
  assert.equal(a.accept({comment:'旧请求'}),false); assert.equal(b.accept({comment:'本次范围过紧。'}),true);
  w.apply('AA',[]); assert.equal(w.comment,''); assert.equal(w.stats().complete,false);
  assert.equal(b.accept({comment:'旧点评'}),false); assert.equal(w.comment,'');
});

test('changing only a public card recomputes weights, preserves the legal line and invalidates old review',()=>{
  const w=createWorkbench(); w.configure({street:'turn',kind:'srp'}); w.start(9,['As','Kd','7c','6d']);
  const line=JSON.stringify(w.scene.line), oldRows=JSON.stringify(w.rows);
  const action=w.scene.actions.find(a=>a.min===undefined); w.apply('*',[{action:action.id,pct:100}]);
  const pending=w.request('review'); w.setBoard(['As','Kd','7c','6d']); assert.equal(w.stats().complete,true);
  assert.throws(()=>w.setBoard(['As','As','7c','6d'])); assert.equal(w.stats().complete,true);
  w.setBoard(['As','Kd','7c','Ac']); assert.equal(JSON.stringify(w.scene.line),line);
  assert.notEqual(JSON.stringify(w.rows),oldRows); assert.deepEqual(w.allocation,{}); assert.equal(pending.accept({comment:'过期'}),false);
});

test('only a definitive failure of the current request allows a fresh model call without losing the answer',()=>{
  const w=start(); w.apply('*',fold);
  const first=w.request('review'); first.failed('same');
  const second=w.request('review'); assert.equal(first.payload.requestId,second.payload.requestId);
  first.failed('new'); const third=w.request('review'); assert.equal(third.payload.requestId,second.payload.requestId);
  third.failed('new'); const next=w.request('review'); assert.notEqual(next.payload.requestId,third.payload.requestId);
  assert.deepEqual(next.payload.allocation,first.payload.allocation); assert.ok(w.stats().complete);
});

test('question retry preserves the key, changed parameters or newer requests discard old results',()=>{
  const w=createWorkbench(), q=w.request('question'), r=w.request('question');
  assert.equal(q.payload.requestId,r.payload.requestId); assert.match(q.payload.requestId,/^[0-9a-f-]{36}$/);
  w.configure({seats:9,depth:300}); assert.equal(r.accept({seed:0,board:[],focus:'过期'}),false); assert.equal(w.scene,null);
  const valid=w.request('question'); assert.notEqual(valid.payload.requestId,r.payload.requestId);
  assert.equal(valid.accept({seed:0,board:[],focus:'分析后位开池范围。'}),true); assert.equal(w.scene.config.depth,300);
  assert.equal(w.focus,'分析后位开池范围。');
});
