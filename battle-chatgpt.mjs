import { app, safeStorage, shell } from 'electron';
import { join } from 'node:path';
import { createChatGPT } from './chatgpt-devkit/packages/local/dist/index.js';
import { battleServer } from './battle-server.mjs';

app.setName('Poker Trainer');
app.setPath('userData', join(app.getPath('appData'), 'Poker Trainer'));
function secureStorage() {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && !['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(safeStorage.getSelectedStorageBackend()))) throw Error('系统安全存储不可用');
  return safeStorage;
}
const client = createChatGPT({
  appId: 'poker-range-trainer', appName: 'Poker Trainer', redirectPort: 0, sendHostId: true,
  credentialEncryption: {
    id: 'electron-safe-storage-v1',
    isAvailable() { try { return !!secureStorage(); } catch { return false; } },
    encrypt: value => secureStorage().encryptString(value),
    decrypt: bytes => secureStorage().decryptString(Buffer.from(bytes)),
  },
  async openBrowser(url) {
    if (new URL(url).origin !== 'https://auth.openai.com') throw Error('登录地址无效');
    await shell.openExternal(url);
  },
});
const server = battleServer({ client });
server.on('error', err => { console.error('无法启动本机牌桌：', err.code); app.exit(1); });
app.whenReady().then(() => {
  app.dock?.hide();
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => console.log(`ChatGPT 套餐牌桌：http://127.0.0.1:${server.address().port}`));
});
