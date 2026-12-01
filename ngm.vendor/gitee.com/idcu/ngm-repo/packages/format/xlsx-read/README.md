# @idcu/format-xlsx-read

零依赖 `.xlsx` 读（OOXML 最小子集），并提供最小写入用于测试/导出。依赖通过参数注入：

```js
import { createXlsxReader } from '@idcu/format-xlsx-read';
import * as Zip from '@idcu/format-zip';
import * as XmlLite from '@idcu/format-xml-lite';

const X = createXlsxReader({ Zip, XmlLite });
const rows = await X.readRows(arrayBuffer); // 二维字符串表，合并全部工作表
const buf = X.build([['姓名', '工时'], ['张三', 8]], '工资');
```

入口：`src/index.mjs`（ESM）/ `src/index.cjs`（CommonJS，同一份 `src/core.js`）。
经典脚本版 `src/vendor/xlsx.js`（挂 `globalThis.Xlsx`）保留 plotpin 的业务表头过滤行为。

写侧专用经典脚本 `src/vendor/xlsx-write.js`（同样挂 `globalThis.Xlsx`，导出面只有 `{ build, colLetter }`）：
懒加载里只需要生成 `.xlsx`、不需要读时才用它。

- **不要与 `xlsx.js` 同时加载**：两者都挂 `global.Xlsx`，后加载者整体覆盖先加载者（`xlsx-write.js` 会带走 `readRows`）。
- 它和 `xlsx.js` 的写侧是同一份实现（`xmlEscape` / `xlsxColLetter` / `xlsxSheetXml` / `buildXlsx` 逐字一致），
  改一处必须同步另一处；`test/xlsx-read.test.mjs` 用写侧产出 zip、再由读侧读回来，盯住往返一致。

0.2.0 新增读取选项（工厂或单次调用均可传）：

- `sheetFilter(rows, sheetPath)`：只合并返回 true 的工作表；全部被过滤时回退第一张表（plotpin 语义）。
- `allowEmpty`：空工作簿返回 `[]` 而不是抛错。
- `maxRows` / `maxCols` / `maxSheets`：覆盖默认上限。

0.3.0 新增逐表读取（供调用方做分表告警/业务表头适配，`readRows` 行为不变）：

- `readSheets(arrayBuffer, opt)` → `[{ name, path, rows }]`，包含空表，顺序与工作簿一致；
  `allowEmpty=true` 且工作簿无工作表时返回 `[]`。
- `listSheets(entries)` → `[{ name, path }]`（同步，输入为 zip 条目表）。
- `parseSheetRows(xmlText, sharedStrings)` → 单表二维字符串数组（同步）。

0.3.1 仅修 manifest，不改 API：

- 兄弟依赖 `zip` / `xml-lite` 从 v0.1.0 对齐到 v0.2.0，与消费方 `ngm.lock` 中实际锁定的版本一致。
- 0.3.0 的 manifest 仍保留历史 refs；其 tag 不移动、不改写，消费方继续锁 0.3.0 时由 ngm 的 root-wins 规则覆盖。新接入方应使用 0.3.1。

0.3.2 新增超限附表跳过（显式选择，默认行为不变）：

- `skipOversizedSheets: true` 时，单张工作表超过 `maxRows` 只跳过该表，并在 `readRows` / `readSheets`
  的返回数组上挂非枚举 `skippedSheets` 计数；所有工作表都超限时仍抛错。
- 不传该选项时仍按原行为抛 `表格行数超过上限`，不静默丢数据。
- 兄弟依赖 `zip` 对齐到 v0.2.1（流式解压上限），`xml-lite` 对齐到 v0.2.1。

0.3.3 修列上限判定，并补写侧专用经典脚本入口：

- `maxCols` 改为按**列号**判定（原 L-36）：只看 `<c>` 个数时，单个 `r="XFD1"` 会把行撑成 16384 项空串；
  现在有值的超列单元格报 `表格列号超过上限 ... 列（单元格 XFD1）`，只有格式、无值的空单元格跳过不算越界。
- 新增 `src/vendor/xlsx-write.js`：只导出 `build` / `colLetter` 的经典脚本入口（约 3.4 KB），
  供只做导出、不读的消费方按需加载；`src/vendor/xlsx.js` 仍是读写完整的版本，行为不变。

为什么是工厂而不是直接 import 依赖：ngm 的 vendor 目录是
`ngm.vendor/<host>/<org>/<repo>/<subPath>`，没有按模块名的 Node 解析；
工厂注入让消费方显式装配，模块之间零隐式路径依赖。

与原 plotpin `js/common/xlsx.js` 的差异：

- 去掉 IIFE/global，改为 `createXlsxReader({ Zip, XmlLite })`；
- 默认 `readRows` 不再按 plotpin 的业务表头过滤工作表；需要旧行为时传 `sheetFilter`；
- `build`/`colLetter`/`LIMITS` 行为保持不变。

来源：plotpin `js/common/xlsx.js` @ `e9fcfb3`（MIT），改造后使用；见仓库根 `NOTICE.md`。
