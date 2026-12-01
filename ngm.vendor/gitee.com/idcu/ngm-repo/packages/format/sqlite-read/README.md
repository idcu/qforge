# @idcu/format-sqlite-read

最小 SQLite 只读解析器，零依赖。直接读取单文件 SQLite 快照的字节（.sqlite / .db / Legacy Anki 包内的 collection.anki2），不依赖 `node:sqlite`，浏览器与 Node 均可用。

## 入口

- ESM：`src/index.mjs`
- CJS：`src/index.cjs`（同一份 `src/core.js` 实现）
- 经典脚本：`src/core.js`（挂载 `globalThis.__idcuSqliteRead`）

## API

```js
import { open, columnsFromSql, readVarint, SqliteReadError, MAGIC } from '@idcu/format-sqlite-read';

const db = open(bytes);          // bytes: Uint8Array / ArrayBuffer / Buffer
db.pageSize;                     // 页大小
db.encodingName;                 // 'UTF-8' | 'UTF-16LE' | 'UTF-16BE'
db.hasTable('notes');
db.tables.notes.columns;         // ['id', 'guid', ...]
const rows = db.readTable('notes', { required: true, limit: 100000 });
rows[0].__rowid;                 // 每行附带 rowid
```

`open(source)` 返回：

| 字段 | 说明 |
|---|---|
| `pageSize` / `usableSize` / `reservedBytes` | 页布局 |
| `pageCount` | 实际可读页数（取头部声明与文件长度较小值） |
| `encoding` / `encodingName` | 文本编码 |
| `freelist` | `{ trunk, count }`，仅头部信息，不遍历 |
| `tables` | `{ 表名: { name, rootPage, sql, columns, pkIndex } }` |
| `master` | sqlite_master 原始行 |
| `hasTable(name)` | 表是否存在 |
| `readTable(name, opts)` | 读全表；`opts.required` 缺表/超限时抛错，`opts.limit` 限制行数 |

## 能力与限制

支持：文件头校验、页大小（`1` → 65536）、表 B-tree 叶子/内部页递归、record header 与 serial type（NULL/整数/浮点/UTF-8/UTF-16/BLOB）、overflow 页链、`INTEGER PRIMARY KEY` 回填 rowid、`columnsFromSql` 列名解析。

不支持：写入、WAL、索引/虚拟表、加密库、跨页 journal。结构损坏时抛 `SqliteReadError`，不静默返回错误行数。

上限：B-tree 深度 64、单表 2,000,000 行（可调 `limit`）、单条记录 payload 64 MB。

来源：qforge `js/utils/sqlite-reader.js`（MIT），仅改为零依赖公共模块，算法与错误语义保持一致。
