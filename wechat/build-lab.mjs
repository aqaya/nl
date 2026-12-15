import {readFileSync, writeFileSync} from 'node:fs';
const url = new URL('../poker-range-analyzer.html', import.meta.url);
const html = readFileSync(url,'utf8');
const start = '/* BEGIN shared poker lab */\n', end = '/* END shared poker lab */';
const modules = ['lab-input','lab-tournament','lab-postflop','lab-table'];
const body = modules.map(name => {
  const text = readFileSync(new URL(`miniprogram/tools/${name}.js`,import.meta.url),'utf8');
  const match = /^module\.exports\s*=[^\n]*;\s*$/m.exec(text);
  if (!match || text.slice(match.index+match[0].length).trim() || /<\/script/i.test(text)) throw Error(`Invalid embeddable module ${name}`);
  return text.slice(0,match.index).trimEnd();
}).join('\n\n')+'\n';
if (html.split(start).length !== 2 || html.split(end).length !== 2) throw Error('Missing or ambiguous calculator boundaries');
const synced = html.slice(0,html.indexOf(start)+start.length)+body+html.slice(html.indexOf(end));
if (process.argv.includes('--check')) {
  if (html !== synced) throw Error('Stale desktop calculators: run node wechat/build-lab.mjs');
} else if (html !== synced) writeFileSync(url,synced);
