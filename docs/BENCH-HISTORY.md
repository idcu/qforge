# 性能收口逐轮记录（BENCH-HISTORY）

> **这份文件是什么**：[BENCH.md](BENCH.md) 的体积收口逐轮记录，自 2026-12-01 起按「只增不删」整段迁到本文件。
> **为什么单独成文**：BENCH.md 一度卡在 60 KB / 600 行纪律线上，继续靠压缩历史段落过线会把读数来历删掉。
> **口径**：本文件只存**已完成轮次**的原始记录，不承载任何判定阈值；判据、现行基线与体积纪律仍以 [BENCH.md](BENCH.md) 为准。
> **怎么加**：新一轮收口先写进 BENCH.md（原文件保留最近两轮），更早的一轮**整段**迁到这里，不删改旧内容。

## 迁入轮次索引

| 轮次 | 主题 | 首屏（gzip / raw，KB） |
|---|---|---|
| §3.2-1 | 2026-11-30 W2 收口：`import` 62→63、全包 125→126（用户裁定） | 340.2 / 906.8 |
| §3.2-2 | 2026-11-30 W3 收口：三口径超线 → 真回收 2 598 B → 放宽到 65/30/129 | 345.1 / 918.2 |
| §3.2-4 | 2026-12-01 高严重度残留（Q-H02 / Q-H07） | 352.2 / 937.8 |
| §3.2-5 | 2026-12-01 批次 2/3 安全边界 / 静默错误 / 只读门禁 | 357.5 / 953.8 |

> §3.2-3（体积纪律「首屏只减不增 + 超线先真回收」）是**规范性约定**而非历史读数，仍留在 [BENCH.md](BENCH.md)。
> 迁入内容与原文件逐字一致（含表格、代码块、数字），只调整了文件归属。

### 3.2-1. 2026-11-30 W2 收口：`import` 62→63、全包 125→126（用户裁定，三件事必须一起记）

**① W1/W2 修复带来的净增（相对 HEAD `6669c86`，按需包并集 28 文件）**

| 文件 | 卡 | gzip 净增 | raw 净增 |
|---|---|---|---|
| `js/modules/data-io.js` | P1-12 | +403 | +1 361 |
| `js/importers/registry.js` | P1-12 | +393 | +1 003 |
| `js/modules/backup-pack.js` | P1-06 | +348 | +934 |
| `js/modules/question-editor.js` | P1-11 | +305 | +975 |
| `js/modules/backup.js` | P1-06 | +238 | +588 |
| `js/modules/sync-dav.js` | P1-07 | +207 | +534 |
| `js/modules/exporter.js` | P1-05 文案 / W1 | +99 | +419 |
| `js/modules/question-manager.js` | P1-10 | +77 | +125 |
| 合计 | | **+2 070** | **+5 939** |

`import` 包只含其中 4 个文件（`data-io`、`registry`、`backup-pack` 的解析侧、`importers/*`），净增约 **+1.3 KB**；
全包去重含全部 8 个，净增约 **+2.0 KB**。

**② 开工前这两条本就超线（不是本轮新增的红）**

`HEAD 6669c86` 实测：`import` **62 378 B（60.9 KB）> 62.0 KB（超 90 B）**、全包去重 **126 005 B（123.1 KB）> 125.0 KB（超 605 B）**。
也就是说本轮开工时 `npm run verify` 的 `check-bundle-size` 已经是红；W2 收口时实测 `import 62.1 / 全包 125.4`，
即本轮净增后距原上限还差 55 B / 444 B（已做过一轮纯注释压缩 −0.4 KB），但**无论如何都过不了原上限**（基线就超）。

**③ 首屏本轮 +7.35 KB gzip，当前无门禁约束**

首屏（95 文件）从 W1 收口的 333.1 KB gzip / 889.3 KB raw 涨到 **340.2 / 906.8**（+7 350 B gzip / +17 852 B raw）。
首屏口径**没有上限门禁**（只有 `docs-check --static` 比对"文档值 / 基线值 / 实测值"三者一致），所以这 7.35 KB 是"记账不变红"的净增。
来源（gzip / raw，字节）：

| 文件 | 卡 | gzip | raw |
|---|---|---|---|
| `js/utils/storage.js` | P1-13 | 2 081 | 5 404 |
| `js/utils/assets.js` | P1-12 | 909 | 2 157 |
| `js/utils/answer-normalize.js` | P1-10 | 617 | 1 225 |
| `js/data/store.js` | P1-02 | 589 | 1 177 |
| `js/data/local-adapter-revlog.js` | P1-01 | 575 | 1 526 |
| `js/data/api-adapter.js` | P1-05 | 557 | 1 374 |
| `js/data/local-adapter-questions.js` | P1-04 +417 / P1-10 +139 | 556 | 1 681 |
| `js/modules/statistics.js` | P1-09 | 383 | 856 |
| `js/utils/quota.js` | P1-14 | 299 | 787 |
| `js/data/local-adapter-banks.js` | P1-03 | 236 | 398 |
| `js/modules/search-filter.js` | P1-10 | 220 | 416 |
| `js/modules/quiz-engine.js` | P1-08 | 189 | 471 |
| `js/app.js` | P1-13 | 139 | 380 |
| 合计（13 文件，其余 82 文件 0 变化） | | **7 350** | **17 852** |

注意口径差异：上表是**首屏（常驻主包）**，不是按需包；本轮 P1 卡改的 `data-io / backup / registry / sync-dav / question-editor` 等
**全部在按需包里、不在首屏**，所以"按需包 +2.1 KB"与"首屏 +7.35 KB"是两套互不重叠的账。
raw 涨得比 gzip 快（7 350 → 17 852，压缩比 0.41）的原因是本轮新增 785 行 js 中注释占 186 行（24%），中文注释 3 B/字且重复度低；
纯代码部分的压缩比约 0.30。测试文件（`scripts/**`，断言 6639→6807）**不计入首屏**，对体积贡献 0 字节。

### 3.2-2. 2026-11-30 W3 收口：首屏 +4.9 KB、按需包并集 +2 712 B（后者已超线，待裁定）

**① 首屏（95 文件，无上限门禁，只有三者一致的记账约束）**

W2 收口 `340.2 KB gzip / 906.8 KB raw` → W3 收口 `**345.1 / 918.2**`（+4.9 KB gzip / +11.4 KB raw，按文档 0.1 KB 精度）。
W3 只动了 9 张卡的源码，逐卡 gzip 净增（`js/**`，与各自 `backup/P2-0x` 原件逐文件 `gzip -9` 相减）：

| 卡 | gzip 净增 | 主要文件 |
|---|---|---|
| P2-01 光标/转义 | +716 | `js/app.js` +441、`js/utils/rich-text.js` 等 |
| P2-02 DomPatch 多根 | +786 | `js/modules/dom-patch.js` +786 |
| P2-03 可访问性 | +317 | `js/modules/bank-manager.js`、`js/styles` 快照相关 |
| P2-04 Loader/Source 原子性 | +1 123 | `js/modules/source.js` +699、`js/modules/loader.js` +424 |
| P2-05 选项删除 | +403 | `js/modules/question-editor.js` +403 |
| P2-06 CSS 重复定义 | +6 | 样式去重（净零） |
| P2-07 答题/复习边界 | +1 319 | `js/modules/exam-timer.js` +514、`js/modules/quiz-session.js` 新增 |
| P2-08 导入器健壮性 | +1 247 | `js/importers/csv-importer.js` +650、`xlsx-importer.js` +295 |
| P2-09 分享/下载/迁移防线 | +1 465 | `js/modules/share-page.js` +411、`data-io.js` +358、`migrate-core.js` +245、`rich-text.js` +235、`exporter.js` +216 |

其中落在**按需包**（并集 28 文件）的是 P2-08（+1 247）与 P2-09（+1 465）；其余卡改的是首屏文件。

**② 已处置（2026-11-30 用户裁定：先真回收，再放宽）**

W3 收口时三口径超线的原始读数（逐文件 gzip -9）：

```text
  import    64.1 /  63.0 KB  ✗ 超 1.1 KB（19 个文件）
  export    29.6 /  29.0 KB  ✗ 超 0.6 KB（7 个文件）
  全包去重   128.7 / 126.0 KB  ✗ 超 2.7 KB（28 个文件）
```

归因：W3 的 P2-08 +1 247 B（csv/xlsx/adapters，在 `import` 内）、P2-09 +1 465 B（`share-page`/`data-io`/`migrate-core`/`rich-text`/`exporter`）、
P2-10 +40 B、P2-12 ≈+250 B；开工前 125.4 KB 距 126.0 只有 0.6 KB 余量，三张卡合计 ≈+3.3 KB，是新增代码顶破，不是基线漂移。

**第一步：真回收 2 598 B（逐文件 gzip -9 实测，删前→删后）**

| 项 | 文件 | 删前 | 删后 | 回收 |
|---|---|---|---|---|
| 死代码：读取半区 89 行（含另一项目 DXF 的 `known()` 列白名单），保留 `build`/`colLetter` | vendor `xlsx-read/src/vendor/xlsx.js` | 3 331 | 1 400 | 1 931 |
| 纯重复头块（与 `docs/` 同一份信息、无约束性措辞） | `adapters-table.js` / `line-parser.js` / `json-importer.js` / `docx-importer.js` | — | — | 124 / 219 / 117 / 225 |
| 合计（门禁口径） | — | — | — | **2 598** |

vendored 包里的 `readRows` 在本仓库 0 引用（读取走 `core.js` 的 `createXlsxReader`），删除后 `Xlsx` 只导出 `build`/`colLetter`；
`xlsx-core.mjs` 里那份读取仍在（该文件不在四个包内，对门禁 0 影响），因此 L-36 的列号判据仍在两份生效实现里。
**含约束内容的 21 个头块全部保留**（如「引号只在字段开头进入引号态」「`cloze` 一律降级」「对外契约逐键不变」「不剥离单个下划线 `_`」等），
逐条理由见 `backup/bundle-slim/CHANGES.md`。

**第二步：放宽上限（用户裁定：W4 还有 4 张卡，不为体积第四次停下）**

`import 63→65`、`export 29→30`、`__all__ 126→129`（`editor`/`backup` 不动）。净放宽属 1 KB 量级，
且是「先减 2.6 KB、再加 3 KB 线」的组合，不是单纯抬阈值。

**收口实测（`node scripts/check-bundle-size.mjs`）**

| 口径 | 字节 | KB | 上限 | 余量 |
|---|---|---|---|---|
| `import` | 63 110 | 61.6 | 65.0 | **3 450 B / 3.4 KB** |
| `export` | 28 383 | 27.7 | 30.0 | **2 337 B / 2.3 KB** |
| `editor` | 27 183 | 26.5 | 27.0 | 465 B / 0.5 KB |
| `backup` | 30 229 | 29.5 | 30.0 | 491 B / 0.5 KB |
| 全包去重 | 129 191 | 126.2 | 129.0 | **2 905 B / 2.8 KB** |

即：三个原本超线的口径现在都有 ≥2.3 KB 余量，门禁通过 ✅。

### 3.2-4. 2026-12-01 高严重度残留收口：首屏 +2.1 KB gzip / +6.3 KB raw

**2026-12-01 高严重度残留修复净增（Q-H02 / Q-H07）**

- 实测首屏：**352.2 KB gzip、937.8 KB raw**，较 §3.2-3 记录 350.1 / 931.5 净增 **+2.1 KB gzip / +6.3 KB raw**。
- 净增来源：`store.js` 为主（迁移续传的「值链」判据、清理前的逐键覆盖门禁 `verifyLSInIdb`
  含 v4 聚合键展开判据、阻断记录键），`local-adapter-questions.js` 只有一行的读盘校验改动。
- 是否可回收：两条都是审计列明的静默数据丢失修复（值被改写后续传跳前缀、IDB 缺键仍删 LS 备份），
  没有新增 UI/功能；可回收的只有措辞，量级 <0.2 KB，按「含约束内容的注释一律保留」不删。
  故按本节第①条流程以 `--allow-first-screen-raise` 刷新基线（记录值变化，不是判定阈值放宽）。

### 3.2-5. 2026-12-01 批次 2/3 安全边界/静默错误/只读门禁：357.5 KB gzip、953.8 KB raw
- 自 §3.2-4 的 352.2/937.8 净增 +5.3/+16.0；来源：`storage.js` 写入口与只读门禁、`migrate-core.js` 版本三分支、`ui-renderer-core.js` 横幅、`app.js` 异常分支。断言 7,115→7,215。
