'use strict';
const {AccountError} = require('./account');

// A v1 caller must upgrade, not retry or read either generation of the live slot.
function retired() {
  throw new AccountError(410,'旧版牌桌同步已停用，请升级小程序后使用云端牌桌。');
}
module.exports = {retired};
