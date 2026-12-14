// The deployed function cannot require files outside cloudfunctions/poker.
import {mkdir, readFile, writeFile} from 'node:fs/promises';
const target = new URL('./cloudfunctions/poker/lib/', import.meta.url);
const check = process.argv.includes('--check');
if (!check) await mkdir(target, {recursive:true});
for (const name of ['cards.js', 'arena.js', 'arena-policy.js']) {
  const source = await readFile(new URL(`./miniprogram/lib/${name}`, import.meta.url), 'utf8');
  const dest = new URL(name, target);
  if (check) {
    if (await readFile(dest, 'utf8') !== source) throw Error(`请运行 node wechat/build-table.mjs 同步 ${name}`);
  } else await writeFile(dest, source);
}
