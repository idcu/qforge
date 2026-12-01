/**
 * Base64 适配层（实现已抽到公共模块 @idcu/core-base64）
 *
 * 唯一实现：分享页 data URL、分享码编解码都仍走 QB.Base64，禁止再复制第三份 btoa/Buffer 逻辑。
 * 本文件只保留 QB.Base64 的导出面；原生能力（Node 的 Buffer / 浏览器的 btoa、atob）
 * 由公共模块按当前环境自选，编码分块（0x8000）与 URL-safe 还原行为与原实现逐字节一致。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const B64 = global.__idcuBase64;

  QB.Base64 = {
    encodeBytes: B64.encodeBytes,
    decodeToBytes: B64.decodeToBytes,
    toUrlSafe: B64.toUrlSafe,
    fromUrlSafe: B64.fromUrlSafe
  };
})(window);
