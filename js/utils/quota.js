/**
 * QB.Quota —— 存储容量口径的唯一出口（零依赖）
 *
 * 背景（C006/C009）：导入链路此前不预检容量——配额耗尽时写到一半才抛
 * QuotaExceededError，前面的分片已经落盘，用户看到的是「写入失败」但库里
 * 多了一半题；而 IDB 模式的写入是异步入队，连「抛错」都未必发生在用户看
 * 到 toast 之前。容量判断散落在 storage.js / ui-renderer.js / data-io.js 三处，
 * 口径不一致（有的用 5MB LocalStorage 配额算 IDB、有的每次全量 stringify）。
 *
 * 本模块只做「口径」：上限、已用、剩余、导入估算。写入事务本身仍在
 * QB.DB.questions.insertMany（预检通过 ≠ 一定写得下，那里还有落盘回读 + 回滚）。
 *
 * 单位统一为**字节**，与 QB.Storage.usageBytes() 一致（UTF-16 近似：每字符 2 字节）。
 */
(function (global) {
  const QB = global.QB = global.QB || {};
  const Q = QB.Quota = QB.Quota || {};

  function isIdb() {
    return !!(QB.Storage && typeof QB.Storage._isIdb === 'function' && QB.Storage._isIdb());
  }

  /** 上限：IDB 由浏览器按磁盘配额管理，同步 API 拿不到——返回 Infinity（异步估算见 estimateAsync） */
  function limitBytes() {
    if (isIdb()) return Infinity;
    const cfg = (QB.CONFIG && QB.CONFIG.STORAGE) || {};
    return Number(cfg.QUOTA_BYTES) || 5 * 1024 * 1024;
  }

  function usageBytes() {
    if (QB.Storage && typeof QB.Storage.usageBytes === 'function') return QB.Storage.usageBytes();
    return 0;
  }

  function remainingBytes() {
    const limit = limitBytes();
    return limit === Infinity ? Infinity : Math.max(0, limit - usageBytes());
  }

  let warnedShardSize = false;

  /**
   * 真实分片常量：唯一来源 CONFIG.LIMITS.QUESTIONS_SHARD_SIZE，与 local-adapter-shard 的写入口径一致。
   * 旧实现读的是不存在的 `LIMITS.SHARD_SIZE` 再 `||200`，于是「把分片改小」后估算永远按 200 算。
   * 常量缺失/非法时才退回 200，并诊断一次（仅估算口径，不改变真实分片大小）。
   */
  function shardSize() {
    const L = QB.CONFIG && QB.CONFIG.LIMITS;
    const n = Number(L && L.QUESTIONS_SHARD_SIZE);
    if (Number.isFinite(n) && n > 0) return n;
    if (!warnedShardSize && typeof console !== 'undefined' && console.warn) {
      warnedShardSize = true;
      console.warn('[quota] CONFIG.LIMITS.QUESTIONS_SHARD_SIZE 缺失或非法，分片开销按 200 估算（仅估算口径，不影响真实写入）');
    }
    return 200;
  }

  /* 分片键与元数据开销：QUESTIONS_SHARD_SIZE 题一个键，另加 1 个 meta 键；键长按 80 字符估。 */
  function shardOverheadBytes(count) {
    return (Math.ceil((count || 0) / shardSize()) + 1) * 80 * 2;
  }

  /** 估算导入 N 题需要多少字节（题目 JSON 长度 × 2 + 分片键开销） */
  function estimateQuestions(list) {
    const qs = list || [];
    let bytes = 0;
    for (let i = 0; i < qs.length; i++) {
      let s;
      try { s = JSON.stringify(qs[i]) || ''; } catch (_) { s = ''; }
      bytes += s.length * 2;
    }
    return bytes + shardOverheadBytes(qs.length);
  }

  /** 预检：估算值 ≤ 剩余空间才允许进入预览/写入（超了直接拒绝，不写任何键） */
  function canFitQuestions(list) {
    const remain = remainingBytes();
    if (remain === Infinity) return true;
    return estimateQuestions(list) <= remain;
  }

  /**
   * 异步容量预检（P0-6）：**不做任何准入判断**。
   * `navigator.storage.estimate()` 是磁盘物理字节（LevelDB 压缩后与字符口径差约 4.5 倍），
   * 拿它和字符口径的估算比较会把「保守拒绝」变成「静默放行到写不进去」，故只作诊断
   * （见 `estimateAsync`，UI/日志须标注「物理字节」）。
   * 幂等落盘仍由写入路径的异常捕获 + 落盘回读 + 回滚兜底，绝不冒充「已检查」。
   * @param {Array<Object>} list
   * @returns {Promise<{ok:boolean, checked:boolean, need:number, available:null}>}
   */
  async function canFitQuestionsAsync(list) {
    return { ok: true, checked: false, need: estimateQuestions(list), available: null };
  }

  /** IDB 模式异步估算（诊断用：物理字节；不可用时返回 null；禁止进入限额判断） */
  async function estimateAsync() {
    try {
      const st = global.navigator && global.navigator.storage;
      if (st && typeof st.estimate === 'function') {
        const r = await st.estimate();
        return { quota: r.quota || 0, usage: r.usage || 0, available: Math.max(0, (r.quota || 0) - (r.usage || 0)) };
      }
    } catch (_) { /* 隐私模式/无权限：按未知处理 */ }
    return null;
  }

  // formatBytes 已下沉到 L0 的 QB.Helpers（T06），此处仅保留 QB.Quota 的对外别名，行为不变
  const formatBytes = function (n) { return QB.Helpers.formatBytes(n); };

  /* ---------------- 用量快照（C009）：渲染热路径不再全量 stringify ----------------
   * 以前 `renderStorageHealth` 每次渲染都调 `Storage.usageBytes()`：IDB 下遍历整库 +
   * JSON.stringify，50k 题库一次首页可达数十毫秒。这里改为「启动/显式 refresh 时算一次，
   * 之后按写入增量维护」，渲染只读 `view()`（O(1)）。
   *
   * 增量维护的口径与 usageBytes 一致：值 JSON 长度 + 键长 + 2，乘 2（UTF-16）。
   * 旧值未知时：LS 直接读磁盘原文长度（不 JSON.parse），IDB 视为 0（缓存即权威）。
   * 增量出现负值/未知删除 → 标记 dirty，下一次 refresh 全量校正（兜底，不静默错账）。
   */
  const meter = {
    ready: false, used: 0, limit: 0, backend: 'ls', at: 0, dirty: false,
    /** 部分视图（外壳水合）：用量未统计，不推导、不参与限额判断 */
    partial: false,
    /** used/limit 是否来自 navigator.storage.estimate（物理字节，仅展示/诊断） */
    physical: false
  };

  /** 值字节唯一实现（R-07）：JSON 长度 + 键长 + 2，×2（UTF-16）；Storage.usageBytes 复用 */
  function bytesOfValue(key, value) {
    try { return ((JSON.stringify(value) || '').length + String(key).length + 2) * 2; } catch (_) {
      return (String(key).length + 2) * 2;
    }
  }

  /** 同口径的「已知序列化字符数」版本：写路径已 stringify 过时直接换算，免二次序列化 */
  function bytesOfChars(key, chars) {
    return (chars + String(key).length + 2) * 2;
  }

  /**
   * 写路径据此决定「是否为计费付一次序列化」：快照未就绪时 trackWrite 直接返回，
   * 此时为长度序列化纯属浪费（例如启动 refresh 之前、或门禁形态 Quota.meter.ready=false）。
   */
  function isMeterReady() { return meter.ready; }

  function diskBytes(key) {
    if (isIdb()) return 0;
    try {
      const raw = global.localStorage.getItem(QB.Storage.fullKeyOf(key));
      if (raw == null) return 0;
      return (raw.length + String(key).length + 2) * 2;
    } catch (_) {
      return null; // 读不到 → 交给 refresh 校正
    }
  }

  /**
   * 写入后按增量调整快照（oldKnown=false 时旧值从磁盘探测）。
   * newChars/oldChars：调用方已持有的 JSON 文本长度（Storage 写路径的序列化结果或磁盘原文长度）；
   * 传 undefined 则回退 bytesOfValue，计费口径完全一致。
   */
  function trackWrite(key, newValue, oldValue, oldKnown, newChars, oldChars) {
    if (!meter.ready) return; // 基线未建立：等 refresh 时全量算
    const nb = typeof newChars === 'number' ? bytesOfChars(key, newChars) : bytesOfValue(key, newValue);
    const ob = typeof oldChars === 'number' ? bytesOfChars(key, oldChars)
      : oldKnown ? bytesOfValue(key, oldValue) : diskBytes(key);
    if (ob == null) { meter.dirty = true; meter.used += nb; return; }
    meter.used += nb - ob;
    meter.at = Date.now();
    if (meter.used < 0) { meter.used = 0; meter.dirty = true; }
  }

  /** 删除后按增量调整快照（旧值未知 → dirty，等全量校正）；oldChars 同上 */
  function trackDelete(key, oldValue, oldKnown, oldChars) {
    if (!meter.ready) return;
    const ob = typeof oldChars === 'number' ? bytesOfChars(key, oldChars)
      : oldKnown ? bytesOfValue(key, oldValue) : diskBytes(key);
    if (ob == null) { meter.dirty = true; return; }
    meter.used = Math.max(0, meter.used - ob);
    meter.at = Date.now();
  }

  /** 后端切换/整库清空：丢弃快照，下一次 refresh 重建基线 */
  function reset() {
    meter.ready = false; meter.used = 0; meter.limit = 0; meter.dirty = false; meter.at = 0;
    meter.partial = false; meter.physical = false;
  }

  /**
   * 渲染直接读的快照（O(1)，绝不做全量序列化）。
   * @returns {{ready:boolean, partial:boolean, physical:boolean, backend:string, usedBytes:number, limitBytes:number, ratio:number|null, dirty:boolean}}
   */
  function view() {
    const limit = meter.limit > 0 ? meter.limit : null;
    return {
      ready: meter.ready,
      partial: meter.partial === true,
      physical: meter.physical === true,
      backend: meter.backend,
      usedBytes: Math.max(0, Math.round(meter.used)),
      limitBytes: limit,
      ratio: limit ? Math.max(0, meter.used / limit) : null,
      dirty: meter.dirty,
      at: meter.at
    };
  }

  /**
   * 重建快照（启动、恢复/导入等低频路径调用一次；不在渲染里调）。
   * 外壳水合（部分题目视图）下**不推导**：置 ready=false + partial=true，不自动全量读；
   * 需要数值的异步路径先 `await Storage.ensureAll()` 再调本函数。
   * IDB 全量视图优先用 `navigator.storage.estimate()` 的 usage/quota 展示（**物理字节**，
   * 仅展示/诊断，禁止进入任何限额判断）；拿不到时 used 走字符口径全量估算、limit=0。
   * @returns {Promise<object>} view()
   */
  async function refresh() {
    const S = QB.Storage;
    if (!S) return reset(), view();
    let used = 0;
    let limit = 0;
    let physical = false;
    if (isIdb()) {
      if (typeof S.isFullyHydrated === 'function' && !S.isFullyHydrated()) {
        // 部分视图：绝不返回部分推导值（会把字符口径低估成「放行导入」）
        meter.ready = false;
        meter.partial = true;
        meter.physical = false;
        meter.backend = 'idb';
        meter.used = 0;
        meter.limit = 0;
        meter.dirty = false;
        meter.at = Date.now();
        return view();
      }
      meter.partial = false;
      const est = await estimateAsync();
      // estimate 成功即用它展示：quota 为 0/未知只影响上限展示，不代表 usage 不可用。
      // （C009 复测：旧逻辑要求 quota>0，Node 替身返回 quota=0 时退回全量扫描，
      // 50k 题库一次 refresh 产生 39.6MB 大对象垃圾、峰值超 40MB；浏览器真实路径不会这样。）
      if (est) {
        limit = est.quota > 0 ? est.quota : 0;
        if (est.usage > 0) { used = est.usage; physical = true; } else { used = usageBytes(); }
      } else {
        limit = 0;
        used = usageBytes();
      }
    } else {
      meter.partial = false;
      limit = limitBytes();
      used = usageBytes();
    }
    meter.ready = true;
    meter.backend = isIdb() ? 'idb' : 'ls';
    meter.physical = physical;
    meter.used = Math.max(0, Number(used) || 0);
    meter.limit = Number(limit) || 0;
    meter.dirty = false;
    meter.at = Date.now();
    return view();
  }

  Object.assign(Q, {
    isIdb: isIdb, limitBytes: limitBytes, usageBytes: usageBytes, remainingBytes: remainingBytes,
    shardOverheadBytes: shardOverheadBytes, estimateQuestions: estimateQuestions,
    canFitQuestions: canFitQuestions, canFitQuestionsAsync: canFitQuestionsAsync,
    estimateAsync: estimateAsync, formatBytes: formatBytes,
    bytesOfValue: bytesOfValue, bytesOfChars: bytesOfChars, diskBytes: diskBytes,
    isMeterReady: isMeterReady,
    trackWrite: trackWrite, trackDelete: trackDelete, reset: reset, view: view, refresh: refresh
  });
})(typeof window !== 'undefined' ? window : globalThis);
