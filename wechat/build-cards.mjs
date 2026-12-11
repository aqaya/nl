import {readFile, writeFile} from 'node:fs/promises';
const html = await readFile(new URL('../poker-range-analyzer.html',import.meta.url),'utf8');
const constants = ['AB_RANK_ORDER','AB_SUITS','RANKS','abBB'].map(key => html.match(new RegExp(`^const ${key} = .+;$`,'m'))[0]);
const names = ['abBuildDeck','abShuffle','abHoleCardsToKey','abRankIndex','abSuit','abEval5','_abPartialHandDesc','abBestHandFrom7','_calcBattleSidePots'];
const source = names.map(key => {
  const start = html.indexOf(`\nfunction ${key}(`)+1;
  if (!start) throw Error(`Missing ${key}`);
  const first = html.indexOf('\n',start);
  return html.slice(start,html[first-1] === '}' ? first : html.indexOf('\n}',first)+2);
});
const file = new URL('miniprogram/lib/cards.js',import.meta.url);
const content = [...constants,...source,`module.exports = {${names.join(', ')}};\n`].join('\n\n');
if (process.argv.includes('--check')) {
  if ((await readFile(file,'utf8')) !== content) throw Error('请运行 node wechat/build-cards.mjs 同步牌力核心');
} else await writeFile(file,content);
