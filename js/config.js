/**
 * 全局配置（唯一事实来源，禁止在业务模块散落部署/调优常量）
 *
 * 分层约定：
 *   - 部署/网络（前后端分离、限流）→ NETWORK / ASSETS / WORKERS
 *   - 容量与调优阈值           → LIMITS / STORAGE
 *   - 题型/难度等业务字典       → TYPES / TYPE_LABELS / DIFFICULTY_*
 * 不进配置的：FSRS 算法权重与学习步骤、OOXML/ZIP/XML 等协议常量、解析正则
 * （它们是规范事实而非部署选项，改动需配套测试）。
 *
 * 通过 DATA_BACKEND 切换数据后端：本期为 'local'（LocalStorage），后续可切 'api'（REST）。
 * 前后端分离时设 NETWORK.API_BASE_URL（留空 = 同源相对路径，如 '/api' 或 'https://host/api'）。
 * 详见 docs/ARCHITECTURE.md、docs/API-CONTRACT.md、docs/DEVELOPMENT.md §配置。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  // material 为材料题（一层嵌套，子问题为前六种普通题型；见 docs/SPEC-material.md）
  const TYPES = ['judge', 'single', 'multi', 'indefinite', 'fill', 'essay', 'material'];

  // ---- 分组配置（新代码请用分组路径；顶层旧键保留以向后兼容） ----
  const NETWORK = {
    // REST 后端基址：'' = 同源相对路径（部署到同域时零配置）；分离部署填 'https://api.example.com'
    API_BASE_URL: '',
    API_TIMEOUT_MS: 15000,        // REST 请求默认超时（api-adapter 实现时读取）
    // L-25：api 模式批量请求的有界并发（1–8，超出夹取）。默认 4 是保守值：
    // 50k 题库按 200 题/分片约 250 次请求，串行约需 250 个往返。设为 1 退回串行。
    API_CONCURRENCY: 4,
    // 可选共享令牌（服务端 API_TOKEN 一致时启用）：请求自动带 Authorization: Bearer <token>。
    // 注意：这是单用户/自托管的共享密钥，不是账号体系；同源公开部署时前端包内可见，仅作最低限度访问控制。
    API_TOKEN: '',
    // CSP 网络出口白名单（部署期声明，运行时不做拦截）：
    // 默认 connect-src 仅 'self'；分离部署后端/WebDAV/URL 导入到其他 origin 时，
    // 把 origin（如 'https://api.example.com'）同时加入本数组、index.html 的 CSP meta
    // 与 scripts/lib/security-headers.mjs 的 CSP（两处逐字符一致，pwa.test 守护）。
    // 注意：本数组只作文档/部署清单，浏览器实际以 CSP 头/meta 为准。
    CSP_CONNECT_ALLOWLIST: [],
    URL_IMPORT_MAX_BYTES: 8 * 1024 * 1024, // 网络地址导入单文件上限
    URL_IMPORT_TIMEOUT_MS: 15000           // 网络地址导入拉取超时
  };

  // LocalStorage 键前缀与配额估算
  const STORAGE = {
    PREFIX: 'qb',
    QUOTA_BYTES: 5 * 1024 * 1024, // 按浏览器常见下限 5MB 保守估算
    WARN_RATIO: 0.7,              // 占用率告警阈值
    DANGER_RATIO: 0.85,
    WRITE_DELAY_MS: 200           // 防抖落盘间隔（setSync 同步穿透不受此限）
  };

  // 容量上限/调优
  const LIMITS = {
    QUESTIONS_PER_QUIZ: 50,
    POINTS_PER_CORRECT: 10,
    DEFAULT_EXAM_MINUTES: 30,
    HISTORY_MAX: 500,             // 本地历史记录 FIFO 上限
    REVLOG_MAX: 20000,            // FSRS 评分日志 FIFO 上限（约 0.8MB）
    QUESTIONS_SHARD_SIZE: 200,    // 单库题目分片大小（尾分片可不满；单题增删改只重写所在分片）
    // 复习队列默认限额（按题库可在 bank.sched 覆盖；0=该组不排）
    NEW_PER_DAY: 20,              // 每日新题上限
    REVIEW_PER_DAY: 200,         // 每日到期复习上限
    // 错题/薄弱一键组卷（C010）：薄弱 = 逐题正确率 < WEAK_ACCURACY% 且作答 >= WEAK_MIN_ATTEMPTS
    WEAK_MIN_ATTEMPTS: 2,
    WEAK_ACCURACY: 60,
    // 分享回链/粘贴码（C011）：硬上限 = qbk 字节；软阈值 = 回链字符数（超过提示优先发分享码）
    SHARE_MAX_BYTES: 8 * 1024 * 1024,
    SHARE_URL_SOFT_LIMIT: 64 * 1024,
    // 本地文件导入单文件上限（R-20）：在 FileReader/解析前按 file.size 拒绝，避免整文件读入内存。
    // 初值 16MiB（REFACTOR-PLAN 建议值，待产品确认）；网络地址导入仍受 NETWORK.URL_IMPORT_MAX_BYTES（8MiB）约束。
    IMPORT_MAX_BYTES: 16 * 1024 * 1024,
    // 题目批注（C012，纯本地）：单题批注字符上限（超出截断，防止题包/分享码异常膨胀）
    ANNOTATION_MAX_LENGTH: 5000,
    // 单库批注总量上限（UTF-8 字节，C026）：写入/导入超限时拒绝并给出可见提示；
    // 导出超限时先确认「不含批注继续」，不静默截断（2MiB ≈ 540 题 × 5000 字符的 77%）
    ANNOTATION_TOTAL_MAX_BYTES: 2 * 1024 * 1024,
    // 备份弹窗：LocalStorage 模式已用空间告警阈值（超过提示受 ~5MB 限制；不阻断导出）
    BACKUP_LS_WARN_BYTES: 4 * 1024 * 1024,
    // Quizlet .txt 接管上限：按 text.length（UTF-16 单元）比较，超过视为非 Quizlet，交回其他导入器
    QUIZLET_MAX_TEXT_LENGTH: 4 * 1024 * 1024,
    // 纯 JSON 备份（无图）读取/导出上限（P1-14）：与 zip-reader 的总量/条目上限对齐，
    // 超限时导出前拒绝并建议改用 .qfbk 或分库，避免产出读不回来的备份。
    BACKUP_JSON_MAX_BYTES: 64 * 1024 * 1024,
    BACKUP_MAX_KEYS: 10000,
    // xlsx 解析行列上限（P1-17）：由解析内核在解析前拒绝，避免超大表把标签页内存打满
    XLSX_MAX_ROWS: 200000,
    XLSX_MAX_COLS: 1000
  };

  // 题目图片资产（IndexedDB；改库名等于换存储实例，不会迁移旧图）
  const ASSETS = {
    IDB_NAME: 'qforge',
    IDB_VERSION: 1,
    IDB_STORE: 'assets'
  };

  // Web Worker（相对页面的资源路径；CDN 化时改这里）
  const WORKERS = {
    FSRS_URL: 'js/workers/fsrs-worker.js'
  };

  /**
   * 后端切换覆盖（**仅配置层**，不属于 UI 代码）：
   *   1) `window.__QF_BACKEND__ = 'api'` + `window.__QF_API__ = 'http://host:8788'`；
   *   2) 或 URL 查询串 `?backend=api&api=http://host:8788`（本地验收参考后端用，见 DEVELOPMENT §1）。
   * 未提供时不改变默认（local），保证既有行为不变。
   */
  /** 覆盖开关只对本地开发/双击场景开放：file:// 或 localhost/127.0.0.1/[::1] */
  function isDevOrigin(loc) {
    if (!loc || typeof loc !== 'object') return false;
    if (loc.protocol === 'file:') return true;
    const host = String(loc.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  }
  function backendOverride() {
    const out = { backend: null, api: null };
    try {
      const loc = global.location;
      // 生产域名一律忽略覆盖：避免一条带 ?backend= 的链接把用户数据切到别的后端
      if (!isDevOrigin(loc)) return out;
      if (typeof global.__QF_BACKEND__ === 'string') out.backend = global.__QF_BACKEND__;
      if (typeof global.__QF_API__ === 'string') out.api = global.__QF_API__;
      const search = (loc && typeof loc.search === 'string') ? loc.search : '';
      if (search && typeof global.URLSearchParams === 'function') {
        const qs = new global.URLSearchParams(search);
        if (qs.get('backend')) out.backend = qs.get('backend');
        if (qs.get('api') !== null) out.api = qs.get('api');
      }
    } catch (e) { /* 无 location/URLSearchParams 的环境（Node 测试）忽略 */ }
    return out;
  }
  const OVERRIDE = backendOverride();

  QB.CONFIG = {
    APP_NAME: '淬题',
    VERSION: '1.0.3',

    // 数据后端：'local' | 'api'（可由 backendOverride 覆盖，见上）
    DATA_BACKEND: OVERRIDE.backend || 'local',
    API_BASE_URL: OVERRIDE.api == null ? NETWORK.API_BASE_URL : OVERRIDE.api,

    // 分组
    NETWORK, STORAGE, LIMITS, ASSETS, WORKERS,

    // 存储（顶层旧键，向后兼容）
    STORAGE_PREFIX: STORAGE.PREFIX,
    STORAGE_QUOTA_BYTES: STORAGE.QUOTA_BYTES,
    STORAGE_WARN_RATIO: STORAGE.WARN_RATIO,
    STORAGE_DANGER_RATIO: STORAGE.DANGER_RATIO,

    // 答题（顶层旧键 + LIMITS 镜像）
    QUESTIONS_PER_QUIZ: LIMITS.QUESTIONS_PER_QUIZ,
    POINTS_PER_CORRECT: LIMITS.POINTS_PER_CORRECT,
    DEFAULT_EXAM_MINUTES: LIMITS.DEFAULT_EXAM_MINUTES,
    DEDUPE_ON_IMPORT: true,
    // 答题时是否随机排列单选/多选题的选项（答案同步重映射；仅影响当次作答，不改落库数据）
    SHUFFLE_OPTIONS: true,

    // 题型定义（唯一事实来源，禁止在各模块里散落硬编码）
    TYPES: TYPES,
    TYPE_LABELS: {
      judge: '判断题',
      single: '单选题',
      multi: '多选题',
      indefinite: '不定项',
      fill: '填空题',
      essay: '简答题',
      material: '材料题'
    },
    // 题型短标签（列表/角标用）
    TYPE_BADGES: {
      judge: '判断',
      single: '单选',
      multi: '多选',
      indefinite: '不定项',
      fill: '填空',
      essay: '简答',
      material: '材料'
    },

    // 难度定义（唯一事实来源）：1 最简单 … 5 最难；0/缺省 = 未设置
    DIFFICULTY_LEVELS: [1, 2, 3, 4, 5],
    DIFFICULTY_LABELS: { 0: '未设置', 1: '很易', 2: '较易', 3: '中等', 4: '较难', 5: '很难' }
  };

  /** 题型中文名 */
  QB.typeLabel = function (type) {
    return QB.CONFIG.TYPE_LABELS[type] || type;
  };

  /** 题型短标签 */
  QB.typeBadge = function (type) {
    return QB.CONFIG.TYPE_BADGES[type] || type;
  };

  /** 难度中文名 */
  QB.difficultyLabel = function (d) {
    const n = Number(d) || 0;
    return QB.CONFIG.DIFFICULTY_LABELS[n] || QB.CONFIG.DIFFICULTY_LABELS[0];
  };
})(window);
