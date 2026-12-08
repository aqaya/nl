#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"

fail() { printf '配置中止：%s\n' "$1" >&2; exit 1; }
ask() {
  printf '%s [%s]：' "$1" "$2" >&2
  IFS= read -r answer || exit 1
  answer=${answer:-$2}
}

printf '1/4 检查项目环境\n'
[[ ! -e .env && ! -L .env ]] || fail '已有 .env，不会覆盖，也没有改动 MySQL。请先检查现有配置。'
command -v node >/dev/null || fail '请先安装项目所需的 Node.js。'
node -e 'require("mysql2/promise"); require("node:util").parseEnv || process.exit(1)' 2>/dev/null || fail '请使用支持 --env-file 的新版 Node.js，并在项目目录执行 npm ci。'

printf '2/4 选择本机 MySQL 连接（请先启动 MySQL 服务）\n'
ask '连接方式：socket 或 tcp' socket; mode=$answer
port=3306; socket=''; pubkey=''
case "$mode" in
  tcp) ask '127.0.0.1 的 MySQL 端口' 3306; port=$answer
       [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || fail '端口必须在 1–65535 之间。'
       ask '本机 MySQL 服务端 RSA 公钥路径（不是私钥）' /opt/homebrew/var/mysql/public_key.pem; pubkey=$answer
       [[ $pubkey =~ ^/[a-zA-Z0-9_./\ -]+$ && -f $pubkey && -r $pubkey ]] || fail '请指定可读的本机公钥文件，或选择 socket。' ;;
  socket) ask '本机 Unix socket 的绝对路径' /tmp/mysql.sock; socket=$answer
          [[ $socket =~ ^/[a-zA-Z0-9_./\ -]+$ && $socket != //* && -S $socket ]] || fail '路径不是可用的本机 socket。' ;;
  *) fail '连接方式只能是 tcp 或 socket。' ;;
esac
ask '管理员用户名' root; admin=$answer
ask '要新建的专用库名（只用英文字母和数字）' pokerhistory; db=$answer
[[ $db =~ ^[A-Za-z][A-Za-z0-9]{0,63}$ ]] || fail '库名须以字母开头，只能含字母和数字。'
ask '要新建的应用用户名' poker_trainer; user=$answer
[[ $user =~ ^[A-Za-z][A-Za-z0-9_]{0,31}$ ]] || fail '用户名须以字母开头，最多 32 个字母、数字或下划线。'

printf '3/4 即将新建库 %s、专用账号 %s，并生成项目 .env。已有同名库或账号时将退出，不接管、不重置。\n' "$db" "$user"
ask '确认执行？输入 yes，其余取消' no; [[ $answer == yes ]] || { printf '已取消，未做更改。\n'; exit 0; }
printf '管理员密码（输入不显示，无密码直接回车）：' >&2
IFS= read -rs password || exit 1
printf '\n' >&2
node --input-type=module - "$mode" "$port" "$socket" "$admin" "$db" "$user" "$pubkey" 3<<<"$password" <<'NODE'
import { readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import mysql from 'mysql2/promise';
import { createHistoryStore } from './battle-history.mjs';
const [mode, port, socketPath, admin, database, user, keyPath] = process.argv.slice(2);
const transport = mode === 'tcp' ? { host: '127.0.0.1', port: Number(port) } : { socketPath };
const host = mode === 'tcp' ? '127.0.0.1' : 'localhost';
const temp = `.env.mysql-${randomUUID()}`;
let conn, store, staged = false, created = false, published = false;
try {
  if (keyPath) {
    transport.serverPublicKey = readFileSync(keyPath, 'utf8');
    if (!transport.serverPublicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw Object.assign(Error(), { code: '文件不是 PEM 公钥' });
  }
  conn = await mysql.createConnection({ ...transport, user: admin, password: readFileSync(3, 'utf8').replace(/\n$/, ''), connectTimeout: 5000 });
  const [[db]] = await conn.execute('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [database]);
  const [[account]] = await conn.execute('SELECT COUNT(*) AS n FROM mysql.user WHERE user = ?', [user]);
  if (db.n || account.n) throw Object.assign(Error(), { code: '同名数据库或账号已存在，请换用新的名称' });
  const secret = 'Aa9!' + randomBytes(24).toString('hex');
  const env = `BATTLE_MYSQL_DATABASE=${database}\nBATTLE_MYSQL_USER=${user}\nBATTLE_MYSQL_PASSWORD=${secret}\nBATTLE_MYSQL_HOST=127.0.0.1\nBATTLE_MYSQL_PORT=${port}\nBATTLE_MYSQL_SERVER_PUBLIC_KEY="${keyPath}"\nBATTLE_MYSQL_SOCKET="${socketPath}"\n`;
  writeFileSync(temp, env, { mode: 0o600, flag: 'wx' }); staged = true;
  await conn.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`); created = true;
  await conn.query(`CREATE USER '${user}'@'${host}' IDENTIFIED BY '${secret}'`);
  await conn.query(`GRANT CREATE, SELECT, INSERT, DELETE ON \`${database}\`.* TO '${user}'@'${host}'`);
  console.log('4/4 使用应用账号验证连接、初始化历史表并读取牌局列表');
  store = createHistoryStore(parseEnv(readFileSync(temp, 'utf8')));
  await store.listHands(1);
  linkSync(temp, '.env'); published = true;
} catch (err) {
  console.error('配置未完成：', err.code || '请检查本机服务、账号权限及连接参数');
  if (created) console.error(`数据库已创建，不会自动删除或重置账号；请检查授权。恢复配置保存在 ${temp}，请勿分享或提交。`);
  process.exitCode = 1;
} finally {
  if (staged && (!created || published)) unlinkSync(temp);
  await store?.close(); await conn?.end();
}
NODE
unset password
printf '配置完成，.env 仅当前用户可读写。启动牌桌：\n  node --env-file=.env battle-server.mjs\n'
