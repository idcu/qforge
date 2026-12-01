/* @idcu/core-rich-text —— ESM 入口（读取 UMD 挂到 globalThis 的实现） */
import './core.js';

const U = globalThis.__idcuRichText;
if (!U) throw new Error('@idcu/core-rich-text: core.js 未正确加载');

export const {
  createRichText, defaultEscapeHtml,
  render, toPlain, collectAssets, escapeHtml,
  SUP_RE, SUB_RE, ASSET_RE, ASSET_ID_RE,
  classes, assetPrefix
} = U;

export default U;
