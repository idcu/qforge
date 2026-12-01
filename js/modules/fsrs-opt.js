/**
 * FSRS-6 个性化参数优化器（存储层 + 一键训练，零依赖）
 *
 * 数据：每次评分追加 {id,t,h,r,b} 到 qb:user:revlog（b=bankId：按题库隔离训练
 * 数据；2026-10 前的旧日志无 b，只参与全局训练，不静默归入任何题库）。
 * 训练数值逻辑（样本/损失/梯度/Adam/门控）在 fsrs-train-core.js，本模块负责：
 *   - revlog 与权重的**存取**（全局 + 按题库 preset）——一律经 QB.DB.revlog/weights 契约层
 *     （local-adapter 直写 LocalStorage / api-adapter 走 REST），故读写均为异步（await）
 *   - train()：存储包装（测试与回退用，异步）
 *   - trainAsync()：优先 Worker、不满足或失败自动回退主线程（UI 入口，见 fsrs-train-client.js）
 *   - 增量重训：已有采纳权重时以其为热启动起点（WARM_ITERATIONS 少迭代），门控基线仍为
 *     官方默认（口径不变）；shouldRetrain() 纯读判定「距上次训练新增样本是否达标」。
 * 冷启动：日志不足或无显著改善时始终使用官方默认权重，绝不伪拟合。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const Core = QB.FSRSTrainCore;
  // revlog FIFO 上限：唯一配置源为 QB.CONFIG.LIMITS.REVLOG_MAX（此处只读配置，不反向依赖 L1 实现）
  const LOG_LIMIT = (QB.CONFIG && QB.CONFIG.LIMITS && QB.CONFIG.LIMITS.REVLOG_MAX) || 20000;

  /* ---------------- revlog 读写（经契约层 QB.DB.revlog） ---------------- */

  async function readLog() {
    return await QB.DB.revlog.list();
  }

  /** 增量重训触发阈值：距上次训练新增 revlog 条数达到该值才值得重训 */
  const RETRAIN_MIN_NEW = Core.MIN_SAMPLES;

  /** 上次采纳的权重（作增量重训热启动起点）；无则 null（从官方默认起点训练） */
  async function warmWeightsFor(bankId) {
    const meta = await getWeightsMeta(bankId);
    return meta && Array.isArray(meta.w) ? meta.w.slice() : null;
  }

  /** 训练时间点之后追加的条数（Q-M08 满载/重建口径）；无 trainedAt 时按全部日志估算 */
  function countSince(log, trainedAt) {
    if (!(trainedAt > 0)) return log.length;
    let n = 0;
    for (let i = 0; i < log.length; i++) {
      const e = log[i];
      if (e && Number(e.t) > trainedAt) n++;
    }
    return n;
  }

  /**
   * 是否需要重训（纯读，不写盘）：距上次训练新增 revlog 条数 ≥ 阈值即建议重训。
   * 供 UI 提示「有新数据可训练」；不改变任何状态、不自动训练。
   * Q-M08：revlog 是 FIFO（上限 LOG_LIMIT），满载后 logLen 恒等于上限，「长度差」永远为 0；
   * 日志被清空/重建（logLen < trainedLogLen）同理失真。这两种情况改按 trainedAt 之后的条数判定，
   * 结果里的 basis 标明本次用的是哪个口径（length|time）。
   * @param {string} [bankId] 作用域（省略=全局）
   * @param {{minNew?:number}} [opts]
   * @returns {Promise<{retrain:boolean, newCount:number, sinceLen:number, logLen:number, hasWeights:boolean, minNew:number, basis:string}>}
   */
  async function shouldRetrain(bankId, opts) {
    opts = opts || {};
    const minNew = opts.minNew == null ? RETRAIN_MIN_NEW : opts.minNew;
    const meta = await getWeightsMeta(bankId);
    const log = await readLogForScope(bankId);
    const logLen = log.length;
    const sinceLen = meta && typeof meta.trainedLogLen === 'number' ? meta.trainedLogLen : 0;
    // 满载（长度不再增长）或日志比训练点还短（清空/重建）→ 长度差不可用，走时间口径
    const byTime = logLen >= LOG_LIMIT || logLen < sinceLen;
    const newCount = byTime
      ? countSince(log, meta && Number(meta.trainedAt))
      : Math.max(0, logLen - sinceLen);
    return {
      retrain: newCount >= minNew,
      newCount: newCount, sinceLen: sinceLen, logLen: logLen,
      hasWeights: !!meta, minNew: minNew, basis: byTime ? 'time' : 'length'
    };
  }

  /**
   * 按作用域取训练日志：bankId 省略=全局（含旧无 b 日志）；
   * 传 bankId=仅该库评分（严格相等，无 b 的旧日志不计入，避免跨科目串样本）。
   */
  async function readLogForScope(bankId) {
    const all = await readLog();
    return bankId ? all.filter((e) => e && e.b === bankId) : all;
  }

  /** 追加评分日志（经契约层，补 id/时间戳与 FIFO 裁剪在实现侧），返回追加后的完整日志 */
  async function appendLog(entries) {
    return await QB.DB.revlog.append(entries);
  }

  /* ---------------- 权重存取（全局 + 按题库 preset，经契约层 QB.DB.weights） ----------------
   * 存储结构：{ global?: {w,...meta}, banks?: { [bankId]: {w,...meta} } }
   * normalizeStore 的纯归一实现已下沉 utils/weights.js（数据层与领域模块共用）。
   * 旧版本 {w,...}（单组全局权重）读取时自动归一为 global，不写迁移。
   * 训练样本同样按作用域读取（readLogForScope）：按库训练只用该库 revlog，
   * 全局训练用全部（含旧无 b 日志），preset 与训练数据作用域一致。 */

  // 归一逻辑已下沉 utils/weights.js（数据层可直接使用，避免「数据→应用」反向依赖）
  const normalizeStore = QB.Weights.normalizeStore;

  async function readStore() {
    return await QB.DB.weights.read();
  }

  function validMeta(meta) {
    return meta && Array.isArray(meta.w) && meta.w.length === QB.FSRS.DEFAULT_W.length ? meta : null;
  }

  /** 活动权重：题库 preset → 全局 → 官方默认 */
  async function getActiveWeights(bankId) {
    const store = await readStore();
    const meta = (bankId && validMeta(store.banks[bankId])) || validMeta(store.global);
    return meta ? meta.w.slice() : QB.FSRS.DEFAULT_W.slice();
  }

  /** 某作用域训练元数据（bankId 省略=全局）；无则 null */
  async function getWeightsMeta(bankId) {
    const store = await readStore();
    if (bankId) return validMeta(store.banks[bankId]) || null;
    return validMeta(store.global);
  }

  async function writeStore(store) {
    return await QB.DB.weights.write(store);
  }

  /* 权重整表读改写必须串行：两个 scope 并发训练时，后写若用旧快照会覆盖先写的 preset。
     页内用队列保序；跨标签在支持 Web Locks 的环境（https/localhost/现代浏览器）用同名锁
     把「读 → 改 → 写」整体包住，避免两个标签各持旧快照互相覆盖。
     不支持的浏览器（或 file:// 下的旧实现）自动退回页内队列——语义退化为原先的行为，
     不引入存储格式变化，也不阻塞保存。 */
  let writeQueue = Promise.resolve();
  function enqueueWrite(task) {
    const run = writeQueue.then(task, task);
    writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 所有标签写的是同一份权重存储，锁名必须固定且带应用前缀 */
  const WEIGHTS_LOCK = 'qforge:fsrs-weights';

  /** Web Locks 能力探测（每次调用时取，便于测试注入与运行时降级） */
  function locksApi() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    return nav && nav.locks && typeof nav.locks.request === 'function' ? nav.locks : null;
  }

  /** 在跨标签锁内执行读改写；无 Web Locks 时直接执行（页内队列已保证本页串行） */
  function withWeightsLock(task) {
    const locks = locksApi();
    if (!locks) return task();
    return locks.request(WEIGHTS_LOCK, task);
  }

  function saveWeights(w, meta, bankId) {
    return enqueueWrite(() => withWeightsLock(async () => {
      const store = await readStore();
      const entry = Object.assign({ w: w.slice(), trainedAt: Date.now() }, meta || {});
      if (bankId) store.banks[bankId] = entry;
      else store.global = entry;
      await writeStore(store);
    }));
  }

  /** 删除某题库 preset；省略 bankId 时清除全局权重（与保存同队列 + 同一把跨标签锁） */
  function resetWeights(bankId) {
    return enqueueWrite(() => withWeightsLock(() => QB.DB.weights.remove(bankId)));
  }

  /* ---------------- 一键训练 ---------------- */

  /** 训练写盘元数据（含增量重训上下文：热启动标记与训练点日志长度） */
  function metaOf(res, log, bankId, warmStarted) {
    return {
      samples: res.samples, trainedSamples: res.trainedSamples,
      defaultLoss: res.defaultLoss, loss: res.loss, improvement: res.improvement,
      gateBasis: res.gateBasis, holdoutSamples: res.holdoutSamples,
      warmStarted: !!warmStarted, trainedLogLen: log.length,
      scope: bankId ? 'bank' : 'global'
    };
  }

  /**
   * 训练（存储包装，异步）：bankId 省略=全局日志；传 bankId=仅该库 revlog（preset 与数据同作用域）。
   * 增量重训：若该作用域已有采纳权重，则以其为**热启动起点**（WARM_ITERATIONS 少迭代）；
   * 门控基线始终为官方默认（`initWeights` 不传），improvement 口径不因热启动放宽。
   * @param {Array} [revlogInput] 显式日志（测试注入，优先于作用域读取）
   * @param {string} [bankId] 权重保存与日志过滤作用域：省略=全局，传 id=该题库 preset
   * @returns {Promise<{ok:boolean, reason?:string, warmStarted?:boolean, defaultLoss?:number, loss?:number, improvement?:number, samples:number}>}
   */
  async function train(revlogInput, bankId) {
    const log = revlogInput || (await readLogForScope(bankId));
    const warm = await warmWeightsFor(bankId);
    const res = Core.computeTrain(log, {
      startWeights: warm || undefined,
      iterations: warm ? Core.WARM_ITERATIONS : Core.ITERATIONS
    });
    if (res.ok) await saveWeights(res.weights, metaOf(res, log, bankId, res.warmStarted), bankId);
    return res;
  }

  /**
   * 异步训练（UI 入口）：http(s) 环境走 Web Worker 不阻塞 UI，
   * file:// / Worker 不可用 / 构造或执行失败时自动回退主线程同步计算；
   * 采纳后的写盘仍在本模块完成（Worker 不碰 Storage）。
   * 增量重训的热启动起点与迭代数同样透传（Worker 与主线程一致）。
   */
  async function trainAsync(bankId, deps) {
    const log = await readLogForScope(bankId);
    const warm = await warmWeightsFor(bankId);
    // deps 仅测试注入（env/createWorker/compute），生产调用只传 bankId
    const res = await QB.FSRSTrain.run(log, Object.assign({}, deps, {
      startWeights: warm || undefined,
      iterations: warm ? Core.WARM_ITERATIONS : Core.ITERATIONS
    }));
    if (res.ok) await saveWeights(res.weights, metaOf(res, log, bankId, res.warmStarted), bankId);
    return res;
  }

  QB.FSRSOpt = {
    // 常量自 Core 再导出（保持历史调用方 QB.FSRSOpt.MIN_SAMPLES 等不变）
    MIN_SAMPLES: Core.MIN_SAMPLES,
    MIN_IMPROVE: Core.MIN_IMPROVE,
    LOG_LIMIT: LOG_LIMIT,
    TRAIN_SUBSAMPLE: Core.TRAIN_SUBSAMPLE,
    ITERATIONS: Core.ITERATIONS,
    WARM_ITERATIONS: Core.WARM_ITERATIONS,
    RETRAIN_MIN_NEW: RETRAIN_MIN_NEW,
    // 存储与训练
    readLog, readLogForScope, appendLog, getActiveWeights, getWeightsMeta, saveWeights, resetWeights,
    shouldRetrain, warmWeightsFor,
    // 权重/日志存取（经契约层；均为异步）。normalizeStore 为纯归一函数（实现侧复用）
    normalizeStore, readStore, writeStore,
    train, trainAsync,
    // 纯函数透传（历史调用方/测试用，逻辑唯一来源为 Core）
    buildSequences: Core.buildSequences,
    countSamples: Core.countSamples,
    sampleSequences: Core.sampleSequences,
    loss: Core.loss,
    gradient: Core.gradient,
    optimize: Core.optimize,
    diagnose: async function (revlog) { return Core.diagnose(revlog || (await readLog())); }
  };
})(window);
