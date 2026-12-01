/**
 * SQLite 只读适配层（实现已抽到公共模块 @idcu/format-sqlite-read）
 *
 * 页/B-tree/record/serial type/overflow 解析全部来自公共模块；本层只保留 QB.SqliteReader
 * 的导出面，并补回 qforge 调用方依赖的「截断是显式事实」（Q-L10）：
 * `readTable(name, { limit })` 返回的数组带不可枚举的 `truncated` 标记，
 * `{ required: true }` 超限时抛错（模块只返回行数组，不区分是否截断）。
 * 探测方式为多读一行（limit + 1）后回退，行内容与 B-tree 顺序仍与全量读取一致。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const Sqlite = global.__idcuSqliteRead;

  /* 单表单次读取行数上限（超限只返回前 N 行并标记 truncated） */
  const MAX_ROWS = 2000000;

  function withTruncationFlag(db) {
    const readTable = db.readTable;
    db.readTable = function (name, opts) {
      const o = opts || {};
      const limit = o.limit || MAX_ROWS;
      const rows = readTable.call(db, name, Object.assign({}, o, { limit: limit + 1 }));
      const truncated = rows.length > limit;
      if (truncated) rows.length = limit;
      if (truncated) {
        if (o.required) throw new Sqlite.SqliteReadError('表 ' + name + ' 行数超过上限');
        console.warn('[SqliteReader] 表 ' + name + ' 超过行上限 ' + limit + '，已截断（结果标记 truncated）');
      }
      // 非枚举属性：不改变数组语义（length/遍历/JSON 都不受影响），只给调用方一个可见信号
      Object.defineProperty(rows, 'truncated', { value: truncated, enumerable: false });
      return rows;
    };
    return db;
  }

  function open(source) {
    return withTruncationFlag(Sqlite.open(source));
  }

  QB.SqliteReader = {
    open: open,
    SqliteReadError: Sqlite.SqliteReadError,
    columnsFromSql: Sqlite.columnsFromSql,
    readVarint: Sqlite.readVarint,
    MAGIC: Sqlite.MAGIC
  };
})(typeof window !== 'undefined' ? window : globalThis);
