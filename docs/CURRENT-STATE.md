# 当前状态与已知缺陷（CURRENT-STATE）

> **这份文档是什么**：回答接手时最常问的四件事——现在什么算"绿"、怎么用一条命令验、出问题怎么退回上一个 good state、当前版本与读数各是多少；并把**已知不绿 / 已知无覆盖**的项单独列出，避免把"文档没写红"读成"系统没问题"。
> **读数的唯一声明处**：版本 / CACHE / schema / 去重键由 `scripts/docs-links.mjs` 对代码常量逐行复核；运行项、断言数、门禁数、首屏体积由 `scripts/docs-check.mjs --static` 复核。历史读数在 [BENCH-DATA](BENCH-DATA.md) 与 [BENCH-DATA-HISTORY](BENCH-DATA-HISTORY.md)，逐套件断言数在 [TESTING-SUITES](TESTING-SUITES.md)。
> **本页的重写日期**：2026-11-30。依据是代码现状 + 本轮实测 + [2026-11-30 全量审计](QUALITY-AUDIT-2026-11-30.md)，不是给旧读数打补丁。

## 1. 当前读数（2026-11-30）

| 项 | 当前值 | 事实源 | 谁复核 |
|---|---|---|---|
| 应用版本 | **1.0.3** | `package.json` 与 `js/config.js` | `check-release`（≥ 台账） |
| SW 缓存 | **qforge-v114** | `sw.js` 的 `CACHE` | `check-release`、`sw-runtime` |
| 上次对外发布 | 1.0.3 / qforge-v89 / 2026-11-14 | `docs/release-ledger.json` | `check-release` |
| 存储 schema | **7** | `js/modules/migrate-core.js` | `migrate` 套件 |
| contentHash 版本 | **3**（64 位） | `js/utils/question-id.js` | `smoke` / `shard` 套件 |
| 测试规模 | **43 个运行项（冒烟 + 42 套件）**，**7451 / 7451 通过** | `scripts/docs-baseline.json`（2026-12-01 批次 6 收尾轮 `--write` 刷新，同日实跑） | `test-all`、`docs-check --static` |
| 性能门禁 | **64 项阈值** | `scripts/bench.mjs` 的 `GATE_TOTAL` | `bench --assert` |
| 首屏体积 | 共 98 个文件（90 个 index 内联 js），**367.1 KB gzip / 977.0 KB raw** | 2026-12-01 逐文件 `gzip -9` 实测（Node 26.13 / zlib 1.3.2.1；含 FSRS 换线新增的 vendor 首屏脚本） | `docs-check --static` |
| 代码规模 | 109 个 `js/**` 文件 / 26,094 行（含空行；非空 24,333 行） | 递归读取 `js/**/*.js` | 人工脚本复算 |
| 提交 | HEAD `6669c86`，542 个提交，最后提交 2026-11-24 | `git rev-list --count HEAD` | —— |
| 审计评分 | **7.6 / 10**；70 条风险（9 高 / 19 中 / 36 低 / 6 信息） | [审计落档](QUALITY-AUDIT-2026-11-30.md) | 本轮人工复核 |

### 1.1 首屏体积为什么有三个数字

| 来源 | gzip | raw | 生成/记录时间 | 是否参与门禁 |
|---|---|---|---|---|
| 旧 `CURRENT-STATE`（2026-11-15 重写时） | 331.1 | 883.3 | 2026-11-15 | 历史值，仅作对照 |
| `scripts/docs-baseline.json`（旧） | 330.7 | 882.3 | 2026-11-15T11:29Z | 历史值；2026-11-30 W1 已刷新 |
| `scripts/docs-baseline.json`（W1 记录，历史） | 333.1 | 889.3 | 2026-11-30 W1 收口 | 历史值；2026-11-30 W2 已刷新 |
| `scripts/docs-baseline.json`（W2 记录，历史） | 340.2 | 906.8 | 2026-11-30 W2 收口 | 历史值；2026-11-30 W3 已刷新 |
| `scripts/docs-baseline.json`（W3 记录，历史） | 347.2 | 923.4 | 2026-11-30 W3 收口 | 历史值；2026-11-30 审计修复轮已刷新 |
| `scripts/docs-baseline.json`（现行） | 352.2 | 937.8 | 2026-12-01 高严重度残留修复轮 | **是**：P0-03a 起基线的 `firstScreen` 也参与比对（缺字段/与实测不一致即红） |
| 终局实测（2026-11-30 审计修复轮收口，历史） | 350.1 | 931.5 | 2026-11-30 | 历史值；2026-12-01 已刷新 |

差异来源：2026-11-24 的 `chore(ngm)` 提交钉住 `@idcu/*` vendor 正式版，首屏引用的 vendor 文件字节随之变化；2026-11-30 W1 给 `scripts/lib/idb-memory.mjs` 补 `IDBKeyRange`、给分片写路径加真读盘校验，再叠加 P0-04~P0-07 的 js 改动，合计较 2026-11-15 基线 +2.4 KB gzip / +7.0 KB raw。**W2 收口**（P1-01…P1-15）再叠加 `statistics/search-filter/answer-normalize/assets/registry/backup/sync-dav/quiz-engine/quota/store/api-adapter/data-io` 的改动，较 W1 记录 **+7.1 KB gzip / +17.5 KB raw**（333.1→340.2 / 889.3→906.8）。**W3 收口**（P2-01…P2-14）再叠加 `app/rich-text/dom-patch/bank-manager/source/loader/exporter*/share-page/quiz-*` 与新增 `loader`、`quiz-session` 两个测试套件，较 W2 记录 **+4.9 KB gzip / +11.4 KB raw**（340.2→347.2 / 906.8→923.4）。三段合计自 HEAD 起 **+14.1 KB gzip / +35.1 KB raw**，全部是修复与新增断言的净增，**首屏没有上限门禁**（只有"文档值＝基线值＝实测值"的记账约束）。**审计修复轮**（Q-H01/H03/H04/H05/H06/M07/M11/M13）再叠加 `ui-renderer-core/app/storage/helpers/source/fsrs/judge-answer/answer-normalize` 等改动，较 W3 记录 **+2.9 KB gzip / +8.1 KB raw**（347.2→350.1 / 923.4→931.5），逐文件来源见 [BENCH.md §3.2-3](BENCH.md)。

**W2 处理（2026-11-30，用户已授权每波一次跟随刷新）**：P1 系列新增断言后跑 `node scripts/docs-check.mjs --write` 刷新基线（6639 → 6807、333.1 → 340.2），并按仓库惯例 `sw.js` CACHE 升 v98 + `sw-runtime.test.mjs --write-baseline`（122 文件摘要）。逐卡动作见各 `backup/P1-*/CHANGES.md` 的「跟随动作」，波级读数列在 `backup/W2/CHANGES.md`。刷新的是"记录值"，不是判定阈值。

**W1 处理（2026-11-30，与旧轮记录不同，照实更新）**：P0-04/P0-05/P0-06/P0-07 新增断言后跑 `node scripts/docs-check.mjs --write` 刷新基线（6547 → 6594 → 6639、330.7 → 332.4 → 333.1），并按仓库惯例 `sw.js` CACHE 升 v97 + `sw-runtime.test.mjs --write-baseline`。动作都在 `backup/W1/CHANGES.md` 与各卡 `backup/P0-*/CHANGES.md` 登记；刷新的是"记录值"，不是判定阈值，`docs-check` 的比对逻辑只变严（见下条）。

**P0-03a（同轮）把口径收紧**：首屏测量改为「文本文件先做 CRLF→LF 归一、二进制原样」再逐文件 `gzip -9`；输出行打印 Node 与 zlib 版本（当前 `v26.13.0 / zlib 1.3.2.1-motley-456ae73`）；**基线 `firstScreen` 现在真正参与比对**（以前只写不读），**raw 也纳入文档比对**（以前只比 gzip）。判据变严，未放宽任何阈值。

### 1.2 本轮门禁状态（照实记录）

- **W1 收口实测**：`npm run verify` → **exit=0**；`test-all` 41 项 / 6639 断言 / 0 失败；`bench --assert` 64/64；`check-discipline --strict` 14/14。
- **同轮跟随动作**：`docs-check --write`（断言数与首屏基线）、`sw.js` CACHE v96 → v97、`sw-runtime --write-baseline`（预缓存摘要）。三者均因"新增断言 / 改动 `js/**`"触发，属仓库规约要求的强制同步，不是放宽判据。
- **本轮新增判据**：`scripts/check-modal-contract.mjs`（弹窗 Promise 契约，自带 `--selftest` 8 条）已接入 `verify:fast`，与 `check-async-hygiene` 同级。
- **W2 收口实测**：`npm run verify` → **exit=0**；`test-all` 41 项 / 6807 断言 / 0 失败；`bench --assert` 64/64；`check-discipline --strict` 14/14；首屏 340.2 / 906.8；CACHE v98。
- **W3 收口实测**：`npm run verify` → **exit=0**；`test-all` **43 项 / 7037 断言 / 0 失败**；`bench --assert` 64/64；`check-discipline --strict` 14/14；首屏 347.2 / 923.4；CACHE v100（体积收口时为预缓存摘要一致性再 +1）。
- **审计修复轮实测（2026-11-30，Q-H01/H03/H04/H05/H06/M07/M11/M13）**：`docs-check` 实跑 **43 个运行项、7086 条断言、0 失败（该轮历史读数）**；`docs-check --static` 全一致；按需包门禁全绿（import 61.9/65、export 27.7/30、editor 26.7/27、backup 29.5/30、全包 126.6/129）；首屏 350.1 / 931.5（较 W3 +2.9 / +8.1，逐文件来源见 [BENCH.md §3.2-3](BENCH.md)）；CACHE v104；本轮未跑 `bench --assert` 与 `npm run verify`，不计入性能门禁结论。
- **高严重度残留修复轮实测（2026-12-01，Q-H02/Q-H07）**：`idb` 套件 604 断言（+29）全通过；`storage` 185、`migrate` 373、`import-commit` 87 全通过；首屏 351.6 / 935.8（较审计修复轮 +2.1 / +6.3，来源见 [BENCH.md §3.2-4](BENCH.md)）；CACHE v105。
- **终局收口实测（2026-11-30 W3 最后一次全量）**：`npm run verify` **exit=0**；`test-all` 43 项 / 7037 断言 / 61.3 s；`bench --assert` 64 项全过（heapUsed +3.47 MB ≤ 40 MB）；`docs-check --static` 全一致；`check-discipline --strict` 14/14 → L4；体积五个口径全绿（import 61.6/65、export 27.7/30、editor 26.5/27、backup 29.5/30、全包 126.2/129）。

## 2. 已知不绿 / 已知无覆盖（不能当作已完成）

| 编号 | 事实 | 影响 | 证据位置 |
|---|---|---|---|
| H-01 | ~~IDB 模式下 `Storage.getFresh` 命中本页待写/缓存，分片 `append/update/remove` 的"写后回读校验 + 冲突重试"恒真~~ **W1 已修**：写路径改走 `Storage.readBack/readBackScoped`（真 IDB 读），迁移锁同样真读盘 | 残留：无分布式 CAS，最后写入者获胜仍是既有语义（已在测试注释里写明） | `js/utils/storage.js` 的 `readBack`；`scripts/idb.test.mjs` 的 P0-01 段 |
| H-05 | ~~`scripts/lib/idb-memory.mjs` 没有 `IDBKeyRange`，而生产走 `IDBKeyRange.bound` 区间读~~ **W1 已修**：替身补齐 `IDBKeyRange` + `onversionchange`/`blocked` 派发 + `stats()` 计数 | 区间读路径现有 10+ 条边界断言，且用计数器证明生产分支真被执行 | `scripts/lib/idb-memory.mjs`；`scripts/idb.test.mjs` 的 P0-02 段 |
| H-02 | ~~首屏口径三值并存；gzip 不归一换行、不锁 zlib 版本；raw 不校验~~ **W1 已修（P0-03a）**：文本先 CRLF→LF、输出 Node/zlib 版本、`firstScreen` 基线参与比对、raw 纳入文档比对 | **已闭环（2026-11-30）**：CI run 46417049940 的 24 / 26 两格均 347.2 / 923.4，差异 0.0 KB，基线未改；两行原文见 `docs/BENCH-DATA.md` D-19（取数步骤见 `docs/BENCH.md` §0） | `scripts/docs-check.mjs` 的 `measureFirstScreen/firstScreenProblems`；`--selftest` |
| H-03 | ~~`check-async-hygiene --write-baseline` 把当前所有违规写成豁免，reason/expires 硬编码~~ **W1 已修（P0-03b）**：`--write-baseline` 只收紧（新增违规 exit 1）；豁免改为 `--allow` 显式登记，缺 reason/expires 或过期即红（expires ≤ 90 天） | 残留：无 | `scripts/check-async-hygiene.mjs`；29 条 `--selftest` |
| H-04 | ~~`docs-check --static` 的断言数只与基线自洽；断言数取自套件自报末行~~ **W1 已修（P0-03c）**：`test-all` 逐行核 `  ✓ ` / `  ✗ ` 计数并与自报末行比对，下降必须先在 `scripts/assert-drop-notes.json` 声明 | 残留：无（41 个套件实测一致） | `scripts/test-all.mjs` 的 `parseDetailLines/classify` |
| H-08 | ~~三条恒真断言：自比较、orelse 恒真、双分支都通过且不比较权重~~ **W1 已修（P0-04）**：改为区间/严格小于断言，并给 FSRS 优化补 5 条"拒绝=权重逐字节不变 / 采纳=换新"断言 | 残留：无 | `scripts/sched.test.mjs`；`scripts/fsrs-opt.test.mjs` |
| H-07 | ~~诊断报告写入完整 `location.href`（可能含 `#share=` 整库分享码）~~ **W1 已修（P0-06）**：报告只保留 `origin+pathname`，查询串/哈希一律剥离 | 残留：无 | `js/modules/boot-diagnostics.js` 的 `safeHref` |
| H-09 | ~~结果页 `meta.title` 未转义~~ **W1 已修（P0-06）**：`esc(meta.title)` | 残留：无 | `js/modules/ui-renderer-views-result.js` |
| H-06 | ~~行式导入的内联题型标记不锚定~~ **W1 已修（P0-05）**：题型词表唯一化，只认「括号内」或「行首（可带编号）」两种锚定位置 | 残留：词表随新题型需人工扩充 | `js/importers/line-parser.js` |

**70 条风险处置（2026-11-30 收口）**：已修 **63** 条（H-01…H-09 共 9、M-01…M-19 共 19、L 类 35——含 2026-11-30 修的 L-26、L-12、L-27），未修/降级 **1** 条：**L-25 降级为已知限制**——api 模式仅支持自托管小库（≤10k 题），50k 题约 250 次请求、ETag 缓存无上限属已知表现；客户端已于 2026-11-30 做**有界并发收敛**（`API_CONCURRENCY` 默认 4、夹取 1–8，仅并行既有请求，不改端点/请求体/幂等语义），但请求总数未变，**当前未施加运行时限制，仅作已知限制说明**。**L-27 已修（客户端白名单）**：`toWireAttempt` 只发契约内 17 个已知字段，未知字段在客户端丢弃，`api-backend` 新增 7 条断言；服务端**仍必须忽略未知字段**（兼容未升级的旧客户端，契约要求不变）。**L-12 已修（211bb94）**：`file://` 回退路径改主线程分片（`runSliced`，8 ms 让出），实测训练 5 481 ms、330 帧、帧间隔 P95 16.8 ms、与同步逐权重差 0（fsrs-opt 130→132）；原型里的 Blob Worker 路线**未实施**（成本 +14 776 B gzip，被体积纪律否掉），Firefox/Safari 与移动端帧间隔**未验证**。信息类 **6** 条（I-01…I-06，均为已声明的取舍或文档措辞）。逐条归属与理由见 [审计落档](QUALITY-AUDIT-2026-11-30.md) §4–§7 与 ROADMAP §7；后端形态已决（2026-11-30：暂不做，不落服务端），三条重启信号见 [决策备忘](DECISION-BACKEND-TIER1.md) §3。**修完并有回归断言之前，代码注释、文档与提交说明都不得声称该项已防住。**

## 3. 什么叫"绿"

一次判定要同时满足：

1. `npm run verify` **退出码 0**，且输出中没有 `✗` / `FAIL` / `失败` 行；
2. `test-all` 打印 43 个运行项、7451 / 7451 通过、0 失败（2026-12-01 批次 6 收尾轮实跑）；
3. `bench --assert` 的 64 项阈值全部通过（不是"允许若干项超阈值"）；
4. `docs-check --static` 全部一致，`check-release` 通过；
5. `check-discipline --strict` 0 新增豁免、0 新增问题。

**允许存在的告警**：`docs-links` 的"本机绝对路径不可复现"告警不阻断（历史文档里仍有若干条）；除此之外的 `⚠` 都要当作未完成处理。

**必须知道的盲区**：

- `verify` 里的 `docs-check --static` 读 `scripts/docs-baseline.json`，**不会重跑测试**；改过断言、门禁或首屏文件后，不刷新基线就会出现"文档数字绿、实测已漂移"。
- 但**不许用 `--write` 把新违规写成基线**：刷新基线只能用于"数字有意的、已审阅的变化"，且必须单独提交、写明原因。当前基线与工作区一致（352.2 gzip / 937.8 raw，7 115 断言，2026-12-01 审计修复轮刷新；首屏净增来源见 [BENCH.md §3.2-3](BENCH.md)）。
- `tests` 的断言计数来自套件自己打印的末行，不是结构化报告；"数字对得上"不等于"断言还在"。

## 4. 一条命令验证

```bash
npm run verify
```

它依次执行：

- `verify:fast`：`check-ngm` → `check-modules` → `check-layers` → `check-deps` → `check-csp` → `check-changelog` → `check-deletions` → `docs-links` → `check-ci-coverage` → `check-async-hygiene` → `check-bundle-size` → `test-all` → `docs-check --static` → `check-release`；
- `bench`：`node --expose-gc scripts/bench.mjs --assert`（64 项阈值）；
- `check-discipline --strict`：架构纪律扫描（文件规模、层边界、豁免到期等）。

只想快速看代码与测试是否还活：`npm run test`（等价于 `check-ngm` + `test-all`，不覆盖文档、发布与性能门禁）。

期望读数：`test-all` 43 个运行项 / 7451 断言 / 0 失败；`bench` 64/64；全部退出码 0。任何一步非 0 都不算绿。

## 5. 出问题怎么退回上一个 good state

按顺序做，**不要跳步**：

1. **先保住数据**：让用户/自己导出全量备份（含图片资产的 `.qfbk`）。导出端与导入端共用 64 MiB 上限，超限会明确拒绝并提示"分库导出"；不要手工绕过。
2. **代码回退**：对坏提交做 `git revert <commit>`，或把分支指回上一个已验证提交；**不要用 tag 回滚**，也不要把 `CACHE` 退回旧号。
3. **CACHE 前进**：回滚本身也改动 `js/**` 或 `index.html` 时，`CACHE` 必须 +1（例如 `qforge-v103`），再用 SW 运行时套件的 `--write-baseline` 刷新基线；否则已装 SW 的用户会继续拿坏缓存。
4. **数据兼容**：schema 当前为 7；若坏版本已写入新布局，回退版本可能读不懂。此时不要反复启动旧版本，先用备份恢复；迁移类修复必须带"旧数据向前修复"路径（见 [审计决策档案](decisions/audit-2026-11-13.md) §2）。
5. **复验**：回到 good state 后重跑 `npm run verify`，逐项对照本页第 1 节读数；数字不符说明回退不完整。

## 6. 读数的事实源

| 读数 | 唯一来源 | 刷新命令 |
|---|---|---|
| 运行项 / 断言总数 | `scripts/test-all.mjs` 末尾合计 | `node scripts/docs-check.mjs --write`（需授权） |
| 逐套件断言数 | 各套件打印 + `docs/TESTING-SUITES.md` | 同上 |
| 性能门禁条数 | `scripts/bench.mjs` 的 `GATE_TOTAL` | `node --expose-gc scripts/bench.mjs --assert` |
| 首屏文件数 / 体积 | `docs-check` 的固定文件集合 + 工作区字节 | 实测：`node scripts/docs-check.mjs --static` |
| SW 缓存与哈希 | `sw.js` + `scripts/sw-baseline.json` | SW 运行时套件加 `--write-baseline` |
| 应用版本 / 发布台账 | `package.json` + `docs/release-ledger.json` | 发版时手工同步 |

## 7. 维护规则

- 改 `js/**` 或 `index.html` → `CACHE` +1、刷新 `sw-baseline`、更新本页第 1 节。
- 增删断言或门禁 → 先说明原因，再 `docs-check --write`，同步 [TESTING-SUITES](TESTING-SUITES.md)、[BENCH-DATA](BENCH-DATA.md) 与本页。
- 对外发布 → 更新 `release-ledger.json` 与 `package.json` 版本；`CACHE` 继续单调递增。
- 本页不写"应该""大概"：所有数字必须能被上面的命令复算；算不出来就标注"未重跑"或删掉，不要留下静默绿的读数。
