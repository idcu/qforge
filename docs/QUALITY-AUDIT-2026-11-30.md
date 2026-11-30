# 2026-11-30 全量代码审计落档（QUALITY-AUDIT）

> **这份文档是什么**：把仓库外那份 70 条风险的全量审计提炼成仓内可读、可引用的索引。它不是审计原件，也不替代逐条证据；原件在仓库外同级的 `2026-11-30-qforge-audit/outputs/`（`00-审计总览与评分.md`、`01`–`10` 分域报告、`11-风险清单.md`）。
> **审计对象**：HEAD `6669c86`（2026-11-24），只读审计，结束时 `git status --porcelain` 为 0。
> **引用约定**：本文只引用仓库内路径与行号区间；外部原件的绝对路径不写进仓库文档，避免不可复现。

## 1. 结论

**工程质量 7.6 / 10（优秀偏上）**。这是一个"实现质量明显高于工程验证质量"的项目：

- **代码侧**：不变量写得实（迁移全程校验、评分口径收敛、转义纪律、载荷上限、凭据加密），注释解释"为什么"而不是"是什么"，重复实现极少。数据迁移 / 备份 / FSRS 三块达到可交付水准。
- **验证侧**：17,460 行测试 + 17 个门禁脚本，但门禁的**基线可以被自己刷绿**（4 条高风险绕过），而浏览器真正执行的几条关键路径（IDB 区间读、`onversionchange`、SW update、跨标签真并发）**零覆盖**。
- **收口侧**：存在一类系统性小缺陷——"模态关闭不 resolve Promise""结果页标题未转义""行式导入误删题干词"，改动量小、影响可观察。

一句话：**功能正确性可信，保护性声明不可全信。** 凡是代码注释/文档声称"已防住 X"的地方，都要按 H-01/H-05 类问题复核。

## 2. 覆盖与未覆盖

| 范围 | 文件数 | 覆盖方式 |
|---|---|---|
| `js/**`（含 importers/data/modules/utils/workers） | 109 | 逐文件全文读过（无抽样） |
| 入口与外壳：`index.html`、`sw.js`、`js/config.js`、`js/app.js`、manifest、`css/style.css` | 6 | 全文读过 |
| 构建/配置：`package.json`、`ngm.json`、`ngm.lock`、`.ngm-version`、`contracts/*`、`.github/workflows/*` | 9 | 全文读过 |
| `scripts/` 门禁类 17 个 + `lib/` 8 个 + fixtures | 27 | 子代理逐文件；主控复核 6 条关键结论 |
| `scripts/` 测试类 | 40 | 子代理逐文件；主控复核 4 条断言原文 |
| `ngm.vendor`（6 包） | 55 | 包结构、清单、7 个适配层；zip 与 xlsx-read 核心逐行 |
| `docs/`（88 文件）+ CHANGELOG 21 卷 | 88 | 只做数字/链接一致性核对与关键文档定点阅读 |
| `samples/` | 29 | 文件级盘点 + 生成器抽样；未逐题检查内容与隐私 |

**明确未覆盖**：`.analysis/`（101 MB）、`.screenshots/`（418 MB）、`docs/archive/` 与 changelog 正文、`ngm.vendor/*/test/*` 的 vendor 自带测试。

**本轮审计未运行**：`npm run verify` / `npm run test` / `node scripts/test-all.mjs`（`test-all` 会写仓库内进度文件，与只读要求冲突）；仅逐套件跑过 39/40，`api-backend.test.mjs` 因在仓库根建临时目录未运行。**未在真实浏览器执行**：IDB 区间读、`onversionchange`、SW 安装/更新/离线刷新、Esc 关闭弹窗的悬挂行为、分享页图片内嵌。**未在 DST 时区复现**热力图索引错位。**未构造 11 小问材料题**验证编辑器。

## 3. 分域评分

| 域 | 权重 | 分数 | 一句话依据 |
|---|---|---|---|
| 入口与外壳（html/sw/config/app/css） | 5% | 7.5 | 设计克制、CSP/SW 正确；两处 async 回调无 catch、文档读数已漂移 |
| 工具层（utils + worker） | 15% | 8.0 | 唯一实现纪律好、SQLite 解析器防护完整；LS 写非原子/读静默降级 |
| 数据层（data） | 20% | 7.2 | 迁移与回滚强；IDB 下"fresh 读"伪并发、revlog 死循环、续传漏洞 |
| 答题/复习/统计 | 15% | 8.2 | FSRS-6 对齐官方、交卷幂等；材料题自评分值硬编码、DST 索引 |
| UI/路由/编辑器 | 15% | 7.6 | 区域增量与转义纪律好；结果页标题漏转义、模态 Promise 悬挂、保存无防重入 |
| 导入导出/备份/迁移/同步 | 12% | 7.9 | 五版本迁移链 + 加密凭据 + 快照回滚；诊断泄露 href、WebDAV 体积口径 |
| 导入器 | 8% | 7.9 | 损失逐类计数、体积预检；行式题型标记非锚定会改坏题干 |
| 门禁脚本 | 6% | 6.8 | 负例自检与"缺失即红"优秀；基线可自证、计数自报 |
| 测试体系 | 4% | 6.9 | 体量与覆盖面大；恒真断言、假 DOM、关键浏览器路径零覆盖 |
| **加权总分** | 100% | **7.6** | |

（横切资产——契约/vendor/文档/样例/仓库卫生——记 7.2，作为扣分项未单列权重。）

## 4. 高（9 条）

| ID | 定位 | 问题 | 影响面 |
|---|---|---|---|
| H-01 | `js/data/local-adapter-shard.js:206-216`；`js/utils/storage.js:1717-1726` | IDB 模式下 `*Fresh` 读命中本页缓存/待写，"写后回读校验 + 冲突重试"恒真 | 分片 append/update/remove 的并发防线不生效；双标签同片写可能短暂丢条目 |
| H-02 | `scripts/docs-check.mjs:63-67`；`docs/CURRENT-STATE.md` | 审计时 exit=1（本轮文档重写前）；首屏 gzip 有 331.1/330.7/331.0 三个值；gzip 不归一换行、不锁 zlib 版本；raw 不校验 | 审计时 `verify:fast` 与 PR 的 release-check 红；同一 commit 跨 Node 版本可能红绿不一；基线 `firstScreen` 为死数据 |
| H-03 | `scripts/check-async-hygiene.mjs:349-357` | `--write-baseline` 把当前所有违规写成豁免，reason/expires 硬编码 | 新增空 catch/未处理 Promise 一条命令即变绿 |
| H-04 | `scripts/docs-check.mjs:147-163`、`77-91`；`scripts/test-all.mjs:44-60` | static 模式断言数只与基线自洽；断言数取自套件自报末行 | "删断言 + 刷基线"可让 CI 全绿，回归不可见 |
| H-05 | `scripts/lib/idb-memory.mjs`；`js/data/store.js:606`、`658`、`702` | 浏览器真正走的分区间读快路径零覆盖；测试只跑降级全量读 | H-01 这类缺陷无法被现有测试发现 |
| H-06 | `js/importers/line-parser.js:28`、`56-62` | 内联题型标记不锚定，题干中出现"单选题/填空题"等词即被当题型并删除 | DOCX/MD/TXT 导入出现文本损坏与题型误判 |
| H-07 | `js/modules/boot-diagnostics.js:50-56` | 诊断报告声明不含题库内容，却写入完整 `location.href`（可能含 `#share=` 整库分享码） | 用户把诊断文件贴到 issue 即泄露整库题目 |
| H-08 | `scripts/sched.test.mjs:133`、`344-345`；`scripts/fsrs-opt.test.mjs:210-223` | 三条恒真断言：自比较、orelse 恒真、双分支都通过且不比较权重 | FSRS fuzz 进入调度、优化"不写盘"均未被证明 |
| H-09 | `js/modules/ui-renderer-views-result.js:37` | 结果页 `meta.title` 未转义（来源含题库分类/导入数据） | HTML/样式注入；CSP 阻断了脚本执行，但放宽 CSP 即成 XSS |

## 5. 中（19 条）

| ID | 定位 | 问题 |
|---|---|---|
| M-01 | `js/data/local-adapter-revlog.js:196-214` | FIFO 裁剪在分段缺失/为空时 `meta.first` 无上界递增，损坏态下标签页死循环 |
| M-02 | `js/data/store.js:1420-1460` | LS→IDB 续传只比对总数；键集同数变化会漏迁新键，随后清理 LS 副本 |
| M-03 | `js/data/local-adapter-banks.js:64-83` | 先删题库元数据再级联清理；级联失败留下不可见孤儿数据占配额 |
| M-04 | `js/data/local-adapter-questions.js:362` | 单题删除调用 `readAllFresh` 回读全库，50k 题删一题需反序列化全部分片 |
| M-05 | `js/data/api-adapter.js:103-107`、`220` | 200 + 非法 JSON → `payload=null` → 调用方 TypeError，错误信息完全误导 |
| M-06 | `js/modules/backup.js:670`；`backup-pack.js:96-99` | 备份恢复的导入按钮未 catch，坏文件 `JSON.parse` 抛错，选错文件"点了没反应" |
| M-07 | `ui-renderer-core.js:112-121`；`bank-manager.js:13-83`；`exporter.js:162-269`；`data-io.js:333-360`；`backup.js:560-585` | 6 处自建 Promise 弹窗未传 `onClose`，Esc 关闭后永不 settle；20+ 处 `await UI.confirm()` 悬挂 |
| M-08 | `js/modules/sync-dav.js:428` | WebDAV 记录体积用字符串 `.length`（字符数）而非字节；无 ETag 的服务上误报冲突 |
| M-09 | `js/modules/quiz-engine.js:288-300` | 材料题简答自评得分硬编码 10，绕过 `pointOf` 与 pointsMap |
| M-10 | `js/modules/statistics.js:91-103` | 热力图日索引用毫秒差/86400000；DST 时区出现小数下标、格子错位/丢数 |
| M-11 | `js/modules/search-filter.js:12-31` | 关键词与题干归一口径不一致；`HTTP/2`、`C++` 等搜不到；haystack 每次重算 |
| M-12 | `js/modules/question-editor.js:722-736`、`603-625` | 保存按钮无防重入；双击产生重复题目（create 不去重） |
| M-13 | `js/importers/qbk-importer.js:19`；`anki-importer.js:245-261`；`data-io.js:208-213` | 解析阶段即写资产；导入被拒/取消后不回收，孤儿资产占配额且界面不可见 |
| M-14 | `scripts/check-deps.mjs:117-128`；`check-discipline.mjs:54-79` | 例外可省略 `until` 而永不到期；字符串豁免无到期日可刷满分 |
| M-15 | `check-ci-coverage.mjs:26`；`check-layers.mjs:98`；`check-deps.mjs:41-78` | CI 覆盖只认 test.yml；`QB['X']` 与解构可绕过符号扫描 |
| M-16 | `js/utils/storage.js:1290-1311` | LS 多键落盘逐条 setItem，无事务；配额临界时"分数写上了、日志没写上" |
| M-17 | `js/utils/storage.js:1481-1493` | LS 防抖写失败后固定 200ms 无退避重试；配额长期不足时忙循环 + 日志风暴 |
| M-18 | `js/utils/quota.js:41-44` | 读不存在的 `LIMITS.SHARD_SIZE`，靠 `||200` 兜底；改分片大小后配额估算失真 |
| M-19 | `js/utils/storage.js:1664-1684`、`1727-1737` | LS 读解析失败静默当作"键不存在"；数据损坏表现为"题库空了"且无诊断信号 |

## 6. 低（36 条，按域归并）

- **数据/同步（D）**：L-25 API 批量请求数多 + ETag 缓存无上限（**2026-11-30 客户端有界并发收敛**：`NETWORK.API_CONCURRENCY` 默认 4、夹取 1–8，只并行既有请求，请求总数不变，仍为已知限制）；L-26 历史为全局整值读改写，多标签互相覆盖（**2026-11-30 已修**：写前 `getFresh` 重读 + 写后回读校验 + 3 次合并重放，回归断言在 `scripts/storage.test.mjs`；见 [CURRENT-STATE](CURRENT-STATE.md) §2）；L-27 `attempt.to` 无字段白名单（**2026-11-30 已修**：`toWireAttempt` 收敛为 17 个已知字段，未知字段客户端丢弃，`api-backend` 新增 7 条断言；服务端仍要求忽略未知字段以兼容旧客户端）。
- **UI/编辑器（R）**：L-01 每次渲染后光标强制置末；L-02 先转义后截断可能切坏实体；L-03 多根 region 静默丢弃、逐区域写入非原子；L-04 题库卡片无 role/tabindex；L-05 `injected` 非原子；L-06 8MB 上限在读完整包后才判断；L-07 删任一选项都清空已选答案；L-08 `.tag-chip` 重复定义；L-20 `window.open` 未加 noopener；L-21 粘贴解析错误被 Markdown 回退掩盖；L-23 `pagehide` 调 `ProgressSaver.flush()` 未 catch。
- **答题/复习（Q）**：L-09 数字键对不定项静默无效；L-10 设置弹窗 label 未绑定控件；L-11 `warmStarted` 用引用比较；L-12 `file://` 下训练同步阻塞主线程（**2026-11-30 已修**：主线程分片 `runSliced` 落地于 `211bb94`，实测 P95 帧间隔 16.8 ms、与同步逐权重差 0，`fsrs-opt` 130→132；原型中的 Blob Worker 路线**未实施**；Firefox/Safari 与移动端帧间隔未验证）；L-13 `srs.js` 自然日边界第二套实现；L-14 后台标签页节流导致自动交卷延迟。
- **导入器（I）**：L-15 非题目工作表会让整包导入失败；L-16 CSV 引号/分隔符统计缺陷；L-17 难度识别正则含数字、 "易"兜底过宽；L-18 材料题小问 >10 只警告不拒绝。
- **导入导出/备份/迁移（B）**：L-19 分享页图片内嵌依赖 RichText 精确标签格式；L-22 回滚正确性依赖"快照必须是原始 JSON 串"；L-24 CSV 公式防护不含 `\t`/`\r` 前缀。
- **门禁/文档（G）**：L-28 文档数字只校验 7 个文件/12 句式；CSP 只取第一个 meta；删除记录空日期/非反引号路径静默；CI 注释"88 个 script"漂移；L-34 `check-release` 在 sw.js 缺 CACHE 时取 `[1]` 空指针崩溃；L-35 `check-modules` 层数用 `m.layer`、其余用 `m.tier`。
- **测试（T）**：L-29 空断言 `ok(true)`、二选一断言、测试自写解析器、假 DOM、源码字符串断言。
- **仓库卫生/资产（H）**：L-30 `ngm.json`（1.0.0）与 `package.json`（1.0.3）版本双写无人比对；L-31 `samples/` 中 6 个真实题库文件（约 1.3 MB）无来源/授权说明；L-32 `.analysis/` 101 MB、`.screenshots/` 418 MB 未跟踪残留；L-33 `contracts/adapters.json` 残留另一项目模块名 `Dxf`；L-36 vendor xlsx 列索引不校验上限，`r="XFD1"` 可使每行填充 16k 空串。

## 7. 信息（6 条）

| ID | 说明 |
|---|---|
| I-01 | `API_TOKEN` 随前端分发，仅作最低限度访问控制（已声明） |
| I-02 | 收藏跨标签不可合并（已声明技术债，方案 B 另立项） |
| I-03 | 未水合库的旧键不会在本轮迁移中清理，属"清理不彻底"的已知取舍 |
| I-04 | `ngm.vendor/*/test/*.test.mjs` 不自带进本仓 CI |
| I-05 | `samples/gen_fixtures.py` 的 docstring 写旧路径，实际输出正确（修正子代理误判） |
| I-06 | `getScore().pending` 混合"未作答/待自评"，当前统计未误用，属潜在误用点 |

## 8. 同根问题簇

1. **H-01 + H-05 + M-04**：同一根因簇——"fresh 读"在 IDB 下不读盘，测试替身又没有 `IDBKeyRange`，导致并发保护既无效也无测试。修一处（让 fresh 读真正读盘 + 给 idb-memory 加 key range）可同时消解 03-D-01、06-B-04、09-T-04。
2. **H-02 + H-03 + H-04 + M-14 + L-28**：门禁"基线自证"簇。核心是"基线只能由人显式修改、且必须与独立事实源交叉"。
3. **M-07 + M-06 + L-20/L-23**：异步收口簇。统一"弹窗/文件选择/页面卸载"的 Promise 契约（`onClose`/`onCancel` 必传）可一次消解。
4. **H-09 + L-01/L-02**：渲染层"先转义后拼接"的执行不彻底；建议给 `esc` 加一次全量 `innerHTML` 拼接审计脚本（类似 check-csp 的正向扫描）。

## 9. 本轮据此修正的文档声明

| 文档 | 旧说法 | 现说法 |
|---|---|---|
| `docs/ARCHITECTURE.md` §8 #11 | 双标签同片写"已修复（部分）"：写后回读校验 + 3 次重试 | **IDB 模式下回读校验恒真，该保护不成立**；仅 LS/降级路径与"合并钩子最终自愈"部分有效。修完 H-01 前不得声称已防住 |
| `docs/CURRENT-STATE.md` §1 | 首屏 331.1 / 883.3 | 实测 331.0 / 883.1；基线 330.7 / 882.3；三值口径与门禁覆盖范围已写明 |
| `README.md` §0 | 87 首屏 / 28 按需之外仍写"109 文件 24,957 行"与 v94 等混杂读数 | 统一为 115 条装配、87 首屏、v95、41/6547/64，并标注基线与未重跑项 |
| `docs/modules.md` §0 | 手写 js "23,991 行" | 24,957 行（含空行；非空 23,254 行） |
| `docs/README.md` | BENCH "63 项"、modules "99 条" | 64 项、115 条 |

## 10. 行动入口

按 [ROADMAP-2026-11-30](ROADMAP-2026-11-30.md) 的波次推进。优先级不是按编号顺序，而是按"先让保护可信，再修具体缺陷"：

1. **P0**：H-01 / H-05 / H-02 / H-03 / H-04 / H-08 / H-06 / H-07 / H-09 / M-07。
2. **P1**：M-01～M-19 中影响数据正确性与可观测性的条目。
3. **P2**：L 类缺陷、仓库卫生、文档/样例授权。
4. **P3**：竞品差距中的可做项与明确不做项（见 ROADMAP §5）。
