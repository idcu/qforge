/* @idcu/core-base64 —— Base64 / URL-safe 编解码（零依赖）
 * UMD-lite：Node CJS 走 module.exports，浏览器/ESM 走 globalThis.__idcuBase64。
 * 原生能力（Buffer / btoa / atob）通过 createBase64(env) 注入；默认取当前环境原生实现。 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.__idcuBase64 = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function asU8(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (bytes && bytes.buffer instanceof ArrayBuffer) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
    }
    return new Uint8Array(0);
  }

  function resolveEnv(env) {
    const e = env || {};
    const BufferImpl = e.Buffer === undefined
      ? (typeof Buffer !== 'undefined' ? Buffer : null)
      : e.Buffer;
    const btoa = e.btoa === undefined
      ? (typeof globalThis.btoa === 'function' ? globalThis.btoa : null)
      : e.btoa;
    const atob = e.atob === undefined
      ? (typeof globalThis.atob === 'function' ? globalThis.atob : null)
      : e.atob;
    return { BufferImpl, btoa, atob };
  }

  /** 创建一组绑定了指定原生实现的编解码函数 */
  function createBase64(env) {
    const { BufferImpl, btoa, atob } = resolveEnv(env);

    /** 字节 → 标准 Base64（含补位 '='） */
    function encodeBytes(bytes) {
      const u8 = asU8(bytes);
      if (BufferImpl) return BufferImpl.from(u8).toString('base64');
      if (!btoa) throw new Error('当前环境缺少 Base64 编码能力');
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < u8.length; i += chunk) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
      }
      return btoa(bin);
    }

    /** 标准 Base64 → Uint8Array（容忍省略补位；非法字符/长度抛错） */
    function decodeToBytes(b64) {
      const s = String(b64 == null ? '' : b64).replace(/\s+/g, '');
      if (!s) return new Uint8Array(0);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error('Base64 含非法字符');
      if (s.length % 4 === 1) throw new Error('Base64 长度非法');
      const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
      if (BufferImpl) return new Uint8Array(BufferImpl.from(padded, 'base64'));
      if (!atob) throw new Error('当前环境缺少 Base64 解码能力');
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    /** 标准 Base64 → URL-safe（去掉 + / =） */
    function toUrlSafe(b64) {
      return String(b64 || '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    /** URL-safe → 标准 Base64（回填补位） */
    function fromUrlSafe(s) {
      let out = String(s == null ? '' : s).replace(/-/g, '+').replace(/_/g, '/');
      const pad = (4 - (out.length % 4)) % 4;
      return out + '='.repeat(pad);
    }

    return { encodeBytes, decodeToBytes, toUrlSafe, fromUrlSafe };
  }

  return Object.assign({ createBase64 }, createBase64());
});
