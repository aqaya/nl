import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function portFree(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', err => err.code === 'EADDRINUSE' ? resolve(false) : reject(err));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

async function oldListener(port, electron, entry) {
  const { stdout } = await exec('lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], { timeout: 3000 });
  const records = stdout.trimEnd().split(/^p/m).filter(Boolean);
  const match = records.filter(record => record.split('\n').includes(`n127.0.0.1:${port}`));
  if (match.length !== 1) return null;
  const pid = Number(match[0].split('\n')[0]);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const info = await exec('ps', ['-ww', '-p', String(pid), '-o', 'uid=,stat=,command='], { timeout: 3000 });
  const meta = /^(\d+)\s+(\S+)\s+(.+)$/.exec(info.stdout.trim());
  if (!meta || Number(meta[1]) !== process.getuid() || meta[3] !== `${electron} ${entry}`) return null;
  return { pid, suspended: meta[2].startsWith('T') };
}

export async function releaseBattlePort(port, electron, entry) {
  if (await portFree(port)) return;
  const listener = await oldListener(port, electron, entry).catch(() => null);
  if (!listener) {
    if (await portFree(port)) return;
    throw Error(`端口 ${port} 已占用，无法确认是本项目旧牌桌，未终止任何进程。请指定其他 PORT。`);
  }
  console.log(`端口 ${port} 由本项目的旧牌桌 (PID ${listener.pid}) 占用，正在关闭。`);
  try {
    process.kill(listener.pid, 'SIGTERM');
    // A stopped job cannot handle SIGTERM until it resumes.
    if (listener.suspended) process.kill(listener.pid, 'SIGCONT');
  } catch (err) { if (err.code !== 'ESRCH') throw err; }
  const deadline = Date.now() + 5000;
  while (!(await portFree(port))) {
    if (Date.now() >= deadline) throw Error(`端口 ${port} 未在 5 秒内释放，新牌桌未启动。`);
    await delay(100);
  }
}
