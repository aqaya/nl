import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import tools from './wechat/miniprogram/tools/lab.js';

const root = new URL('./wechat/miniprogram/', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const entry = 'pages/toolbox/index', lab = 'tools/pages/lab/index';
function page(path, require, wx) {
  let p;
  new Function('Page','require','wx',read(path+'.js'))(def => { p = def; }, require, wx);
  p.setData = patch => {
    for (const [key, value] of Object.entries(patch)) {
      const field = /^fields\[(\d+)\]\.value$/.exec(key);
      if (field) p.data.fields[field[1]].value = value;
      else p.data[key] = value;
    }
  };
  return p;
}

test('进阶计算室独立于常规工具目录，并打开 tools 分包页面', () => {
  const pack = JSON.parse(read('app.json')).subpackages.find(p => p.root === 'tools');
  assert.ok(pack.pages.includes('pages/lab/index'));
  const button = read(entry+'.wxml').match(/<button[^>]*bindtap="(\w+)"[^>]*>进阶计算室/);
  assert.ok(button);
  let url;
  const p = page(entry, createRequire(new URL(entry+'.js', root)), {navigateTo:args => { url = args.url; }});
  assert.ok(!p.data.groups.some(g=>g.tools.some(tool => tool.id === 'lab')));
  p[button[1]]();
  assert.equal(url, '/'+lab);
});

test('十项示例可见，手动计算；编辑、切换与重置不会保留旧结果或错误', () => {
  const calls = [];
  const p = page(lab, name => {
    assert.equal(name, '../../lab');
    return tools.map(tool => ({...tool, run(values) { calls.push(tool.id); return tool.run(values); }}));
  }, new Proxy({}, {get:(_, key) => assert.fail(`Unexpected wx.${String(key)}`)}));
  assert.deepEqual(new Set(tools.map(t => t.id)), new Set('icm icm-call orbit geometric semibluff polar implied reopen sidepots run-twice'.split(' ')));
  assert.deepEqual(p.data.titles, tools.map(t => t.title));
  const edit = value => p.edit({currentTarget:{dataset:{index:0}}, detail:{value}});
  const cleared = () => { assert.deepEqual(p.data.lines, []); assert.equal(p.data.error, ''); };
  for (const [i, tool] of tools.entries()) {
    if (i) p.choose({detail:{value:String(i)}});
    assert.equal(p.data.index, i);
    assert.equal(p.data.assumption, tool.assumption);
    const fields = tool.fields.map(([key,label,value]) => ({key,label,value}));
    assert.deepEqual(p.data.fields, fields);
    cleared();
    const expected = tool.run(Object.fromEntries(fields.map(f => [f.key,f.value])));
    assert.ok(expected.length);
    p.calculate(); assert.deepEqual(p.data.lines, expected);
    edit('abc'); cleared();
    p.calculate(); assert.ok(p.data.error); assert.deepEqual(p.data.lines, []);
    edit('xyz'); cleared();
    p.calculate(); assert.ok(p.data.error);
    p.reset(); cleared(); assert.deepEqual(p.data.fields, fields);
    p.calculate(); assert.deepEqual(p.data.lines, expected);
  }
  assert.deepEqual(calls, tools.flatMap(tool => Array(4).fill(tool.id)));
});
