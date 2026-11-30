# 后端一等场景（P3-02）立项文档

> **状态：立项草案，未实施。** 本文只定 API 契约要点、威胁模型、数据迁移与兼容口径、准入条件；
> **不改任何代码、不改变任何门禁**。动工前必须逐条满足 §5 的准入条件，并单独排期。
> **2026-11-30 决策：暂不做后端**——不走「只冻契约」的折中，也不落服务端；本文保持草案与 §5 六条准入条件不变，
> L-25 按「api 模式仅支持自托管小库（≤10k 题）」的已知限制处理、L-27 按本契约「服务端必须忽略未知字段」处理
> （两者均**未施加运行时限制**），三条重启信号见 [DECISION-BACKEND-TIER1](DECISION-BACKEND-TIER1.md) §3。
> 关联：[ROADMAP §5](ROADMAP-2026-11-30.md) 的 P3-02、[ARCHITECTURE-DATA](ARCHITECTURE-DATA.md)、[DATABASE](DATABASE.md)。

## 0. 一句话

qforge 现在是「本地优先 + 可选 REST 适配器」的静态应用；P3-02 讨论的是把后端升级为**一等场景**
（多设备、账号、协作），本文给出进入该阶段的契约基线、威胁模型与准入门槛，而不是实现方案。

## 1. 现状事实（本文的起点，均可从代码复核）

- 三种存储形态：`local`（LocalStorage）/ `idb`（IndexedDB）/ `api`（`js/data/api-adapter.js`），默认 local；
  上层统一走 `js/data/store.js` 的 backend 接口。
- `api-adapter` 已实现这些端点：`/api/banks`、`/api/banks/:id`、`/api/banks/:id/questions`、
  `.../questions/batch`、`.../import`、`/api/questions/:id`、`.../reviews`、`/api/revlog`、
  `/api/fsrs-weights(/scope)`、`/api/backup`、`/api/assets(/id)`、`/api/stats`、`/api/history`、`/api/session`。
- 鉴权只有一个可选的共享令牌：`QB.CONFIG.NETWORK.API_TOKEN` → `Authorization: Bearer <token>`；
  `js/config.js` 的注释已明说「这是单用户/自托管的共享密钥，不是账号体系；同源公开部署时前端包内可见」。
- 前端是纯静态资源，CSP 默认 `connect-src 'self'`；分离部署要把 origin 同时加进 `config.js` 白名单、
  `index.html` meta 与 `scripts/lib/security-headers.mjs`（两处逐字符一致，`pwa.test` 守护）。
- 体积上限：导入文件 16 MiB、URL 导入 8 MiB、分享 8 MiB；50k 题库的实测读数见
  [BENCH-DATA D-18](BENCH-DATA.md)。
- 数据形状（服务端要实现同等语义）：题库、题目（200 条/分片）、复习状态（按 hash 分桶）、
  revlog（≤20 000 条 FIFO）、FSRS 权重（global + 按库 preset）、历史（≤500）、会话、资产、备份。

## 2. API 契约要点（v1 基线，先冻结再实现）

### 2.1 资源与语义

| 资源 | 方法 | 幂等 | 备注 |
|---|---|---|---|
| `/api/v1/meta` | GET | 是 | 新增：服务端版本、契约版本、能力位（是否需要登录） |
| `/api/v1/banks` | GET / POST | POST 非幂等 | 列表分页；创建返回服务端 id |
| `/api/v1/banks/:id` | GET / PATCH / DELETE | PATCH 幂等 | 删除必须级联且可审计 |
| `/api/v1/banks/:id/questions` | GET | 是 | `?limit&cursor`，禁止一次返回整库 |
| `.../questions/batch` | POST / PATCH | 是（按 client_op_id） | 返回 per-item 结果，不允许"部分成功但 200" |
| `/api/v1/questions/:id` | GET / PATCH / DELETE | 幂等 | 单题增删改只触碰所在分片（服务端内部实现） |
| `.../reviews` | GET / PUT | PUT 幂等 | 按 hash 批量 upsert |
| `/api/v1/revlog` | POST / GET | POST 非幂等 | 追加语义，服务端负责裁剪策略 |
| `/api/v1/fsrs-weights(/:scope)` | GET / PUT / DELETE | 幂等 | scope = global 或 bank id |
| `/api/v1/assets(/:id)` | POST / GET / DELETE | 幂等 | 内容寻址；禁止把任意 URL 当资产 |
| `/api/v1/backup` | GET / POST | — | 导出/恢复；下载需一次性链接或短期签名 |
| `/api/v1/history`、`/api/v1/session` | GET / POST / PATCH / DELETE | 幂等 | 形状与现有 `toWireAttempt` 一致 |

### 2.2 必须写进契约的横切约定

- **错误体**：`{ "code": string, "message": string, "detail"?: any }`；非 JSON 响应或 5xx 一律按协议错误处理
  （现有实现已是这个口径，不得改）。
- **版本**：路径带 `/v1`；客户端发 `X-QF-Client: <version>+<build>`；服务端弃用先在 `meta` 宣告，窗口 ≥6 个月。
- **并发**：认证资源返回 `ETag`，写请求可带 `If-Match`，冲突回 `409`；无 `If-Match` 时按 LWW 但必须回 `updated_at`。
- **时间与 id**：ISO-8601 UTC；id 服务端生成、不可猜测（禁止自增暴露规模）。
- **幂等**：批量写与恢复必须带 `client_op_id`，服务端去重窗口 ≥24h（客户端重试不产生重复题）。
- **未知字段**：客户端出站不设字段白名单（L-27 的降级口径），因此**服务端必须忽略未知字段**而不是回 400；
  新增字段只能靠契约版本引入，不能靠"客户端恰好没发"。
- **限流与体积**：单请求体建议 ≤1 MiB、批量 ≤500 条；超限回 `413`/`429` + `Retry-After`。
- **缓存**：认证资源 `Cache-Control: no-store`，`Vary: Authorization`；静态资源维持现有 SW 策略。

## 3. 威胁模型

信任边界：浏览器（不可信）→ 反向代理 → 应用服务（可信执行环境）→ 数据库/对象存储。
对手：拿到前端静态包的普通用户、拿到分享链接的外部人、同租户的其他账号、被恶意题库内容诱导的受害者。

| # | 威胁 | 影响 | 现有缓解 | 后端必须新增 |
|---|---|---|---|---|
| T1 | 共享令牌进静态包 | 任何访客可读写全库 | 无（`config.js` 已声明这是最低限度） | 账号/会话体系；**禁止**长期令牌打进前端产物 |
| T2 | 越权访问（IDOR） | 遍历 id 读/删他人题库 | 本地模式无此面 | 每请求 owner 校验；越权一律 `404`（不泄露存在性） |
| T3 | CSRF | 以受害者身份写数据 | Bearer 头天然免疫 | 若改用 cookie，必须 `SameSite=Lax` + CSRF token |
| T4 | 存储型 XSS | 题面/解析注入脚本 | 渲染走 `escapeHtml`，导入器不执行脚本 | 服务端不回写 HTML；响应 `Content-Type` 严格；导出不夹带脚本 |
| T5 | SSRF / URL 导入 | 借服务端打内网 | URL 导入当前由客户端发起并受 CSP 限制 | 服务端若代拉：域名白名单 + 禁私网段 + 重定向不跟随跨域 |
| T6 | DoS（大库/大导出） | 服务不可用 | 客户端有 16/8 MiB 上限 | 请求体上限、分页强制、查询超时、按账号限流 |
| T7 | 备份泄露 | 全量题目外泄 | 备份只落在本地 | 下载鉴权 + 一次性链接 + 传输加密；服务端备份加密存储 |
| T8 | 多租户串数据 | 跨账号看到彼此数据 | 本地键按 bank 前缀隔离 | `owner_id` 强制过滤写进数据层，不靠上层记得传 |
| T9 | 审计缺失 | 事故无法追责 | 无 | 登录、批量删、备份下载、权限变更留审计（不记题面） |
| T10 | 资产投毒 | 上传可执行内容 | 图片走 `data-asset` 白名单 | MIME 校验 + 重编码 + 独立域名下发 |

## 4. 数据迁移与兼容口径

**阶段 A（单用户自托管，最接近现状）**：保留共享令牌，仅补 `meta`、`ETag`、`client_op_id`；
本地数据不迁移，客户端把 `backend` 从 local 切到 api 时做「一次性上传 + 校验和复核」。

**阶段 B（账号化）**：新增 `owner_id`；迁移脚本把既有数据归入默认 owner，保留 bank id，
加唯一键 `(owner_id, id)`；`/api/v1/banks` 只返回本 owner 数据。

**阶段 C（多设备增量）**：以 revlog 追加 + 复习状态分桶为增量单位；冲突先 LWW（`updated_at` + device id 兜底），
实时协同明确不做（P3-04）。

**兼容口径（硬约束）**

1. **形状不变**：`.qbk` / JSON 导出字段与 checksum 算法（FNV-1a 64 位 v3 前缀）不变；后端只换存取，不换数据形状。
2. **双向可退**：任何时刻 `api → local` 必须能导出完整快照并回滚；沿用 `migrate-backend` 的 marker 语义，
   迁移失败保持旧后端不变（不出现"迁移到一半两边都不全"）。
3. **旧客户端可用**：新后端必须兼容未升级的客户端（v1 契约冻结）；新客户端遇到旧后端自动降级到 local。
4. **迁移可验证**：迁移前后逐键比对 + 题数/状态数/revlog 数/权重四类计数一致；不一致即中断并保留原数据。

## 5. 准入条件（全部满足才允许动工）

1. **需求证据**：至少 2 个真实使用方提出多设备或协作诉求，或有明确的维护/付费承诺；仅有"竞品有"不算。
2. **安全基线**：账号/会话、owner 隔离、审计、备份加密四件套有设计评审记录与渗透测试清单（含 T1–T10 逐条结论）。
3. **契约测试**：v1 有独立 conformance 套件（不依赖前端、可对任意实现跑），并作为**新增** CI job 接入；
   不修改现有 17 条门禁的判据。
4. **迁移演练**：用 50k 题库 + 20k revlog 做「本地 → 服务端 → 本地」往返，逐键一致、耗时在可接受范围。
5. **运维就绪**：备份/恢复演练、监控与告警、隐私政策与「删除我的数据」流程。
6. **回滚可行**：local 模式保持一等公民，退回路径写进发布清单。

以上任一不满足，P3-02 维持**条件触发**，不进入实现。

## 6. 明确不做

- 不做实时协同编辑（P3-04）；不做班级/作业/监考（另立专项）。
- 不做服务端渲染，不把后端代码放进本仓库首屏包。
- 不为了"有后端"而牺牲离线：local/idb 仍是默认路径。

## 7. 里程碑草案（未排期）

| 里程碑 | 内容 | 出口判据 |
|---|---|---|
| M0 | 契约冻结 + conformance 套件骨架 | 契约评审通过；套件能对本地 mock 跑通 |
| M1 | 单用户多设备 | ETag/增量同步；两台设备同时写不丢数据 |
| M2 | 账号与 owner 隔离 | T1/T2/T8 有自动化负控 |
| M3 | 只读分享与协作 | 分享链接可撤销；审计可查 |

## 8. 未验证与假设（如实列出）

- 服务端由部署方维护，本仓库不含服务端实现；本文所有端点只描述**客户端已依赖的语义**与建议扩展。
- 限流阈值、保留期、备份保留份数未定，需压测与合规确认后再写进契约。
- 未做任何代码改动；本文不新增门禁、不改变既有判据。
