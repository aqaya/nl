import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { releaseBattlePort } from './battle-port.mjs';

for (const suspended of [false, true]) {
  test(`只释放同项目监听端口：${suspended ? '暂停' : '运行'}的旧牌桌`, { skip: process.platform === 'win32', timeout: 12000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'old battle '));
    const entry = join(dir, 'listener.mjs');
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(entry, `import { createServer } from 'node:net';
const s = createServer(); s.listen(0,'127.0.0.1',()=>console.log(s.address().port));`);
    const old = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(old, 'exit');
    t.after(async () => { if (old.exitCode === null && old.signalCode === null) old.kill('SIGKILL'); await exited; });
    const port = Number((await once(old.stdout, 'data'))[0].toString());
    await assert.rejects(releaseBattlePort(port, process.execPath, join(dir, 'other.mjs')), /未终止任何进程/);
    if (suspended) old.kill('SIGSTOP');
    await releaseBattlePort(port, process.execPath, entry);
    assert.deepEqual(await exited, [null, 'SIGTERM']);
    await releaseBattlePort(port, process.execPath, entry);
    const next = createServer().listen(port, '127.0.0.1');
    await once(next, 'listening');
    await new Promise(resolve => next.close(resolve));
  });
}
