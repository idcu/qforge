/* @idcu/format-sqlite-read —— ESM 入口（读取 UMD 挂到 globalThis 的实现） */
import './core.js';

const U = globalThis.__idcuSqliteRead;
if (!U) throw new Error('@idcu/format-sqlite-read: core.js 未正确加载');

export const { open, SqliteReadError, columnsFromSql, readVarint, MAGIC } = U;

export default U;
