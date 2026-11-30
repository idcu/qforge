# L-12 原型方案：`file://` 下 SRS 训练不再冻住主线程

> **状态：已于 2026-11-30 按方案 B 实施（提交 `211bb94`），本文保留为原型方案与决策依据。**
> 实施口径与读数见 [BENCH-DATA D-20](../../BENCH-DATA.md)；`file://` 回退路径现为 `runSliced`（8 ms 让出），
> 方案 A（Blob Worker）未实施。跨浏览器与移动端帧间隔仍未验证。
> 关联：审计 L-12、`js/modules/fsrs-train-client.js`、`js/modules/fsrs-train-core.js`、`js/workers/fsrs-worker.js`。

## 1. 现状与根因

`fsrs-train-client.js` 的 `supported()` 只在 **http(s)** 且存在 `Worker` 时走后台训练；
`file://`（`location.protocol === 'file:'`）按设计直接回退主线程 `Core.computeTrain(revlog, opts)`。
回退本身是功能兜底（保证可用），代价是**训练期间主线程被独占**：页面不能滚动、不能取消、输入无响应。

浏览器侧原因（探针实测，Edge 142 / `file://`）：

| 构造方式 | 结果 |
|---|---|
| `new Worker('fsrs-worker.js')`（file 路径） | **抛错**：`Failed to construct 'Worker': Script at 'file:///…/fsrs-worker.js' cannot be accessed from origin 'null'` |
| `new Worker(URL.createObjectURL(new Blob([src])))`（Blob URL） | **可用**：`ok: {"ok":true,"echo":"ping"}` |

即：`file://` 不是"没有 Worker"，而是**不能从 file 路径加载 Worker 脚本**；Blob URL 形态可以。

## 2. 收益测算（先量清楚"冻多久"）

用当前主线程实现 `QB.FSRSTrainCore.computeTrain(revlog, { initWeights: QB.FSRS.DEFAULT_W })`
在本机（Node 26.13.0 / i5-11400，单进程无并发）跑合成 revlog，测量同步阻塞时长：

| revlog 条目 | 参与训练样本 | 主线程阻塞 |
|---|---|---|
| 800 | 600 | **836 ms** |
| 3 200 | 2 400 | **3 418 ms** |
| 8 000 | 6 000 | **7 986 ms** |
| 20 000（`REVLOG_MAX`） | 15 000 | **8 692 ms** |

浏览器里的绝对耗时会有出入，但**数量级与"条目数线性、样本封顶 15 000"的形状**可复现；
对照"长任务 >50 ms 即卡顿"的常识，现状是 **17–174 个长任务等价的连续阻塞**，且训练不可取消。
所以 L-12 的收益不是"快一点"，而是**把 0.8–8.7 s 的不可交互变成可交互**。

## 3. 三条候选路线

### 方案 A：Blob URL Worker（把源码内联进 Blob）

- **做法**：把 `fsrs.js` + `fsrs-train-core.js` + worker 胶水作为字符串内联，`URL.createObjectURL(new Blob([src]))` 建 Worker；
  `file://` 下可行（探针已验证），消息协议与现有 `runInWorker` 完全一致，改动集中在 `defaultCreateWorker`。
- **成本（实测源码体积）**：三份源码 raw 36 756 B / **gzip 14 776 B**。首屏或任一按需包都要多背这 ~14.4 KB，
  而当前余量是 import 3.4 KB、全包 2.8 KB——**差约 11.6 KB**，除非再放宽一次（与 2026-11-30 体积纪律直接冲突）。
- **维护成本**：同一份算法出现两份拷贝（内联字符串与真实文件），漂移风险高，需要新增"两份逐字节一致"的判据。
- **结论**：技术可行，**当前不推荐**。

### 方案 B：主线程分片（推荐）

- **做法**：把 `computeTrain` 的 epoch 循环改造成可步进（生成器/分步函数），每片预算 ≤8 ms（约 1 个 epoch 的一部分），
  片间用 `setTimeout(0)`/`MessageChannel` 让出；只在"无 Worker 或 file://"路径启用，http(s) 继续走 Worker。
- **成本**：`fsrs-train-core.js` 内部重构 + 调用点适配，**估算 +0.3–0.6 KB gzip**（实现后以 `check-bundle-size` 实测为准）；
  不加依赖、不加文件、不碰 CSP。
- **收益**：长任务从 0.8–8.7 s 降到 ≤8 ms/片；训练总时长预计 +5–15%（分片调度开销，需原型实测确认），
  换来可取消、可显示进度、页面不冻。
- **风险与对策**：数值必须与现实现逐 epoch 等价——用现有 `fsrs-opt` 套件（130 条断言）守回归，并新增一条
  "分片结果 === 同步结果（逐权重差 0）"的断言（新增断言，不放宽任何旧断言）。

### 方案 C：`file://` 下禁用训练

- 零成本；但直接把"能训练"变成"不能训练"，属于功能倒退，**不推荐**。

## 4. 对比与建议

| | A Blob Worker | B 分片 | C 禁用 |
|---|---|---|---|
| UI 是否冻结 | 否 | 否 | 不适用 |
| 首屏/按需包成本 | **+14.4 KB gzip** | ≈+0.5 KB | 0 |
| 是否要放宽体积 | 是（约 +11.6 KB） | 否 | 否 |
| 算法是否双份 | 是 | 否 | — |
| 可取消/进度 | 是 | 是 | — |

建议：**先做 B**，并把 A 作为"若未来允许 +14.4 KB 或改用构建期内联"的备选。
若最终选 A，必须按 `docs/BENCH.md` §3.2-3 的流程单独裁定放宽，不得顺手 `--write`。

## 5. 验收判据（实施时用，现在只是草案）

1. `file://` 下 20 000 条 revlog 训练期间，`requestAnimationFrame` 间隔 P95 ≤ 20 ms（本机 Edge 实测记录）。
2. 分片结果与同步 `computeTrain` 的权重逐项差 = 0（新断言）。
3. `fsrs-opt` 现有断言一条不减；`npm run verify` 全绿。
4. `check-bundle-size` 五个口径不超线（B 预计只动首屏，首屏无上限，但仍按 §3.2-3 记账）。

## 6. 未验证 / 边界

- 探针只覆盖 **Edge 142 / Windows / `file://`**；Firefox / Safari 的 Blob Worker 与 file:// 行为未测。
- 阻塞时长是 Node 侧实测，浏览器 JIT 与机型差异未测；`REVLOG_MAX` 之外的数据形状（多库混合）未测。
- B 的实际总时长增幅是设计估计，**未实现、未实测**；A 的 14 776 B 是按源文件 `gzip -9` 估的，内联进 bundle 后可能略有出入。
- 本文未修改任何源码；主干行为与门禁保持原样。
