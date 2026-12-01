/* @idcu/core-base64 —— ESM 入口（读取 UMD 挂到 globalThis 的实现） */
import './core.js';

const U = globalThis.__idcuBase64;
if (!U) throw new Error('@idcu/core-base64: core.js 未正确加载');

export const { createBase64, encodeBytes, decodeToBytes, toUrlSafe, fromUrlSafe } = U;

export default U;
