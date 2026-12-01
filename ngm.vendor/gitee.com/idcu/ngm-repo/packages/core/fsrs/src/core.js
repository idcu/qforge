/* @idcu/core-fsrs —— FSRS-6 间隔重复调度器（纯函数，零依赖）
 *
 * 公式与 21 个默认权重逐项对齐官方 FSRS-6，并经 py-fsrs 6.3.2 独立复算核对：
 *   https://github.com/open-spaced-repetition/py-fsrs  （fsrs/scheduler.py）
 *   https://docs.rs/crate/fsrs/6.6.2/source/src/model.rs
 *   https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm
 *
 * 与业务无关：不读写存储、不依赖 DOM/Date 之外的全局对象。随机源通过
 * `createFsrs({ mulberry32 | rand })` 注入；默认 API 使用 Math.random（仅影响
 * opt-in fuzz 的可复现性，不影响公式结果）。
 *
 * 评分 rating（FSRS 语义，1–4）：again(1) / hard(2) / good(3) / easy(4)。
 * 应用层若使用 0–3 评分，请自行 +1 映射。
 *
 * 状态结构：{ algo:'fsrs', due, stability, difficulty, reps, lapses, last, learning? }
 * learning（可空）= 新卡首日学习步骤 / 遗忘后重学：{ step, mode:'new'|'review' }
 * 旧 SM-2 状态（无 stability 字段）首次评分时自动作为 FSRS 新卡处理。
 *
 * 本模块的两处有意裁剪（非算法偏离）：
 *   1. learning steps 是应用层编排的 Anki 风格叠加层；learning/relearning 中只推进
 *      步骤与分钟级 due，S/D 沿用。已毕业卡同日复习走官方 short-term 稳定度。
 *   2. fuzz（间隔抖动）默认关闭；经 `review(..., { fuzzSeed })` 显式开启，
 *      随机源由 createFsrs 注入（需要可复现时传 mulberry32）。
 *
 * UMD-lite：Node CJS 走 module.exports，浏览器/ESM 走 globalThis.__idcuFsrs。
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.__idcuFsrs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DAY = 24 * 60 * 60 * 1000;

  // FSRS-6 官方默认参数（21 个）——py-fsrs 6.3.2 DEFAULT_PARAMETERS / fsrs-rs 6.6.2 一致
  const DEFAULT_W = [
    0.212, 1.2931, 2.3065, 8.2956,        // w0..w3  初始稳定度（again/hard/good/easy）
    6.4133, 0.8334, 3.0194, 0.001,        // w4..w7  初始难度（指数式）/ 难度更新与均值回归权重
    1.8722, 0.1666, 0.796, 1.4835,        // w8..w11 召回稳定度（w8/w9/w10）/ 遗忘稳定度（w11）
    0.0614, 0.2629, 1.6483,               // w12..w14 遗忘稳定度（D 幂次 / (S+1) 幂次 / 恢复率）
    0.6014, 1.8729,                       // w15 hard 惩罚 / w16 easy 奖励
    0.5425, 0.0912, 0.0658,               // w17/w18/w19 同日（short-term）稳定度
    0.1542                                // w20 可学习衰减（取代 4.5 的固定 -0.5）
  ];

  const DECAY_W = 20;
  const MIN_DIFFICULTY = 1;
  const MAX_DIFFICULTY = 10;
  const STABILITY_MIN = 0.001;
  const REQUEST_RETENTION = 0.9;
  const MAX_INTERVAL_DAYS = 36500;
  const RATINGS = { again: 1, hard: 2, good: 3, easy: 4 };
  const LEARNING_STEPS = [60 * 1000, 10 * 60 * 1000];
  const SAME_DAY_LIMIT_DAYS = 1;

  /** 官方 fuzz 区间（py-fsrs 6.3.2 FUZZ_RANGES，与 Anki 一致） */
  const FUZZ_RANGES = [
    { start: 2.5, end: 7, factor: 0.15 },
    { start: 7, end: 20, factor: 0.1 },
    { start: 20, end: Infinity, factor: 0.05 }
  ];

  function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

  /* ---------------- 衰减 / 可提取性 / 间隔 ---------------- */

  function decayOf(w) {
    const d = (w || DEFAULT_W)[DECAY_W];
    return -(typeof d === 'number' && d > 0 ? d : DEFAULT_W[DECAY_W]);
  }

  function factorOf(w) {
    return Math.pow(REQUEST_RETENTION, 1 / decayOf(w)) - 1;
  }

  function powerDecay(elapsedDays, stability, w) {
    if (!(stability > 0)) return 1;
    return Math.pow(1 + factorOf(w) * elapsedDays / stability, decayOf(w));
  }

  /* ---------------- 初始状态 ---------------- */

  function initDifficulty(rating, w, clampIt) {
    w = w || DEFAULT_W;
    const raw = w[4] - Math.exp(w[5] * (rating - 1)) + 1;
    return (clampIt === false) ? raw : clamp(raw, MIN_DIFFICULTY, MAX_DIFFICULTY);
  }

  function initStability(rating, w) {
    w = w || DEFAULT_W;
    return Math.max(w[rating - 1], STABILITY_MIN);
  }

  /* ---------------- 复习后更新 ---------------- */

  function nextDifficulty(d, rating, w) {
    w = w || DEFAULT_W;
    const deltaD = -(w[6] * (rating - 3));
    const damped = d + (MAX_DIFFICULTY - d) * deltaD / 9;
    const target = initDifficulty(RATINGS.easy, w, false);
    const next = w[7] * target + (1 - w[7]) * damped;
    return clamp(next, MIN_DIFFICULTY, MAX_DIFFICULTY);
  }

  function recallStability(d, s, retrievability, rating, w) {
    const hardPenalty = rating === RATINGS.hard ? w[15] : 1;
    const easyBonus = rating === RATINGS.easy ? w[16] : 1;
    return s * (1 + Math.exp(w[8]) * (11 - d) * Math.pow(s, -w[9])
      * (Math.exp((1 - retrievability) * w[10]) - 1) * hardPenalty * easyBonus);
  }

  function forgetStability(d, s, retrievability, w) {
    const raw = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1)
      * Math.exp((1 - retrievability) * w[14]);
    const cap = s / Math.exp(w[17] * w[18]);
    return Math.min(raw, cap);
  }

  /* 同日（short-term）稳定度 S′_s：
   *   G ≥ 3（good/easy）：S·max( e^{w17·(G−3+w18)}·S^{−w19}, 1 )（同日不降）
   *   G ≤ 2（again/hard）：S·e^{w17·(G−3+w18)}·S^{−w19}           （不设下限）
   * 下限只对 G≥3 生效：对 G≥2 全叠 max(…,1) 会让同日 hard 与 good 结果完全相同，
   * 抹平 hard 的惩罚（Q-M07）。 */
  function stabilityShortTerm(s, rating, w) {
    w = w || DEFAULT_W;
    const mult = Math.exp(w[17] * (rating - 3 + w[18])) * Math.pow(s, -w[19]);
    return rating >= RATINGS.good ? s * Math.max(mult, 1) : s * mult;
  }

  function nextStability(d, s, retrievability, rating, w) {
    w = w || DEFAULT_W;
    const ns = rating === RATINGS.again
      ? forgetStability(d, s, retrievability, w)
      : recallStability(d, s, retrievability, rating, w);
    return Math.max(ns, STABILITY_MIN);
  }

  function nextIntervalDays(stability, requestRetention, w, maxDays) {
    const rr = requestRetention || REQUEST_RETENTION;
    const ivl = stability / factorOf(w) * (Math.pow(rr, 1 / decayOf(w)) - 1);
    const cap = Number.isFinite(Number(maxDays)) ? Math.max(1, Math.round(Number(maxDays))) : MAX_INTERVAL_DAYS;
    return clamp(Math.round(ivl), 1, cap);
  }

  /* ---------------- 调度参数（opts.sched 已由调用方归一） ---------------- */

  function schedRetention(sched) {
    const v = sched && Number(sched.requestRetention);
    return isFinite(v) && v > 0 && v < 1 ? v : REQUEST_RETENTION;
  }

  function schedMaxDays(sched) {
    const v = sched && Number(sched.maximumIntervalDays);
    return isFinite(v) && v > 0 ? Math.round(v) : MAX_INTERVAL_DAYS;
  }

  function schedFuzzCap(sched) {
    const v = sched && Number(sched.fuzzMaxDays);
    return isFinite(v) && v > 0 ? Math.round(v) : 0;
  }

  const EASY_CACHE = typeof WeakMap === 'function' ? new WeakMap() : null;
  function schedEasyDays(sched) {
    if (!sched || !Array.isArray(sched.easyDays) || sched.easyDays.length !== 7) return null;
    if (EASY_CACHE && EASY_CACHE.has(sched)) return EASY_CACHE.get(sched);
    const w = sched.easyDays.map((x) => clamp(Math.round(Number(x)), 0, 100));
    const active = w.some((x) => x !== 100) ? w : null;
    if (EASY_CACHE) EASY_CACHE.set(sched, active);
    return active;
  }

  function applyEasyDays(intervalDays, fromTs, weights) {
    if (!Array.isArray(weights) || weights.length !== 7) return intervalDays;
    const ivl = Math.max(1, Math.round(Number(intervalDays) || 1));
    const w = Number(weights[new Date(fromTs + ivl * DAY).getDay()]);
    if (!isFinite(w) || w >= 100) return ivl;
    if (w <= 0) return 1;
    return Math.max(1, Math.round(ivl * w / 100));
  }

  const stepsCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function schedSteps(sched) {
    if (!sched) return LEARNING_STEPS;
    if (stepsCache && stepsCache.has(sched)) return stepsCache.get(sched);
    let ms = LEARNING_STEPS;
    if (Array.isArray(sched.learningSteps) && sched.learningSteps.length) {
      const converted = sched.learningSteps
        .map((x) => Math.round(Number(x) * 1000))
        .filter((x) => isFinite(x) && x > 0)
        .slice(0, 4);
      if (converted.length) ms = converted;
    }
    if (stepsCache) stepsCache.set(sched, ms);
    return ms;
  }

  /* ---------------- fuzz（间隔抖动，opt-in） ---------------- */

  function applyFuzz(intervalDays, rand, maxDeltaDays) {
    if (!(intervalDays >= 2.5)) return intervalDays;
    let delta = 1;
    FUZZ_RANGES.forEach((f) => {
      delta += f.factor * Math.max(Math.min(intervalDays, f.end) - f.start, 0);
    });
    const cap = Number(maxDeltaDays);
    if (isFinite(cap) && cap > 0) delta = Math.min(delta, Math.round(cap));
    let minIvl = Math.max(2, Math.round(intervalDays - delta));
    let maxIvl = Math.min(Math.round(intervalDays + delta), MAX_INTERVAL_DAYS);
    minIvl = Math.min(minIvl, maxIvl);
    const r = typeof rand === 'function' ? rand() : Number(rand);
    const picked = r * (maxIvl - minIvl) + minIvl;
    return Math.min(Math.round(picked), MAX_INTERVAL_DAYS);
  }

  /* ---------------- 时间线 ---------------- */

  function initialState(now) {
    return {
      algo: 'fsrs',
      due: (now == null ? Date.now() : now) || Date.now(),
      stability: 0,
      difficulty: 0,
      reps: 0,
      lapses: 0,
      last: 0
    };
  }

  function withFields(prev, now, s, d, addLapse) {
    const ok = prev && prev.algo === 'fsrs';
    // 历史状态里的 reps/lapses 可能是 NaN（旧版本写入或外部导入）——直接 +1 会让 NaN
    // 永久传播，统计/排序/门禁都读到 NaN。按 0 起算（Q-L11）。
    const reps = ok && Number.isFinite(prev.reps) ? prev.reps : 0;
    const lapses = ok && Number.isFinite(prev.lapses) ? prev.lapses : 0;
    return {
      algo: 'fsrs',
      stability: s,
      difficulty: d,
      reps: reps + 1,
      lapses: lapses + (addLapse ? 1 : 0),
      last: now
    };
  }

  function longTermDue(now, s, w, fuzzRand, sched) {
    const maxDays = schedMaxDays(sched);
    let ivl = nextIntervalDays(s, schedRetention(sched), w, maxDays);
    if (fuzzRand) ivl = clamp(applyFuzz(ivl, fuzzRand, schedFuzzCap(sched)), 1, maxDays);
    const easy = schedEasyDays(sched);
    if (easy) ivl = clamp(applyEasyDays(ivl, now, easy), 1, maxDays);
    return Math.round(now + ivl * DAY);
  }

  function graduate(prev, rating, now, w, mode, fuzzRand, sched) {
    const s = mode === 'new' ? initStability(rating, w) : prev.stability;
    const d = mode === 'new' ? initDifficulty(rating, w) : prev.difficulty;
    return {
      algo: 'fsrs',
      due: longTermDue(now, s, w, fuzzRand, sched),
      stability: s,
      difficulty: d,
      reps: prev.reps,
      lapses: prev.lapses,
      last: now
    };
  }

  function reviewLearning(prev, r, now, w, fuzzRand, steps, sched) {
    const mode = prev.learning.mode;
    const step = clamp(Math.round(prev.learning.step || 0), 0, steps.length - 1);
    const base = {
      algo: 'fsrs', stability: prev.stability, difficulty: prev.difficulty,
      // reps 可能是 NaN，先归一再 +1（同 withFields，Q-L11）
      reps: (Number.isFinite(prev.reps) ? prev.reps : 0) + 1,
      lapses: Number.isFinite(prev.lapses) ? prev.lapses : 0,
      last: now
    };
    if (r === RATINGS.again) {
      return Object.assign(base, { due: now + steps[0], learning: { step: 0, mode: mode } });
    }
    if (r === RATINGS.hard) {
      return Object.assign(base, { due: now + steps[step], learning: { step: step, mode: mode } });
    }
    if (r === RATINGS.good && step + 1 < steps.length) {
      return Object.assign(base, { due: now + steps[step + 1], learning: { step: step + 1, mode: mode } });
    }
    return graduate(base, r, now, w, mode, fuzzRand, sched);
  }

  function reviewNew(r, now, w, fuzzRand, steps, sched) {
    const s = initStability(r, w);
    const d = initDifficulty(r, w);
    const base = { algo: 'fsrs', stability: s, difficulty: d, reps: 1, lapses: r === RATINGS.again ? 1 : 0, last: now };
    if (r === RATINGS.again || r === RATINGS.hard) {
      return Object.assign(base, { due: now + steps[0], learning: { step: 0, mode: 'new' } });
    }
    if (r === RATINGS.good && steps.length > 1) {
      return Object.assign(base, { due: now + steps[1], learning: { step: 1, mode: 'new' } });
    }
    return graduate(base, r, now, w, 'new', fuzzRand, sched);
  }

  /* ---------------- 工厂：随机源注入 ---------------- */

  /**
   * @param {{mulberry32?:function(number):function():number, rand?:function():number}} [deps]
   *   mulberry32：种子 → [0,1) 随机源工厂。提供时 `review({fuzzSeed})` 可逐位复现；
   *   rand：无 mulberry32 时用于 fuzz 的随机源，默认 Math.random。
   */
  function createFsrs(deps) {
    deps = deps || {};
    const mulberry32 = typeof deps.mulberry32 === 'function' ? deps.mulberry32 : null;
    const rand = typeof deps.rand === 'function' ? deps.rand : Math.random;

    function fuzzRandom(opts, sched) {
      const fuzzOn = opts.fuzzSeed != null || (sched != null && sched.fuzz === true);
      if (!fuzzOn) return null;
      if (mulberry32) return mulberry32(opts.fuzzSeed == null ? 0 : opts.fuzzSeed | 0);
      return rand;
    }

    function review(prev, rating, now, w, opts) {
      w = w || DEFAULT_W;
      now = now == null ? Date.now() : now;
      const n = Number(rating);
      const r = clamp(Math.round(Number.isNaN(n) ? RATINGS.good : n), 1, 4);
      opts = opts || {};
      const sched = opts.sched || null;
      const fuzzRand = fuzzRandom(opts, sched);
      const steps = schedSteps(sched);

      if (prev && prev.algo === 'fsrs' && prev.learning) {
        return reviewLearning(prev, r, now, w, fuzzRand, steps, sched);
      }
      if (!(prev && prev.algo === 'fsrs' && prev.stability > 0)) {
        return reviewNew(r, now, w, fuzzRand, steps, sched);
      }

      // 时钟回拨（now < prev.last）不能把 elapsed 夹成 0：那会被当成「同日复习」走短期
      // 稳定度，间隔永远长不起来。回拨视为「至少隔了一个自然日」，走长期公式（Q-L11）。
      const rawElapsedDays = prev.last ? (now - prev.last) / DAY : 0;
      const elapsedDays = rawElapsedDays < 0 ? SAME_DAY_LIMIT_DAYS : Math.max(0, rawElapsedDays);
      const retrievability = powerDecay(elapsedDays, prev.stability, w);
      const d = nextDifficulty(prev.difficulty || initDifficulty(r, w), r, w);
      const s = elapsedDays < SAME_DAY_LIMIT_DAYS
        ? Math.max(stabilityShortTerm(prev.stability, r, w), STABILITY_MIN)
        : nextStability(d, prev.stability, retrievability, r, w);

      const out = withFields(prev, now, s, d, r === RATINGS.again);
      if (r === RATINGS.again) {
        out.due = now + steps[0];
        out.learning = { step: 0, mode: 'review' };
        return out;
      }
      out.due = longTermDue(now, s, w, fuzzRand, sched);
      return out;
    }

    return {
      RATINGS,
      DEFAULT_W,
      DECAY: decayOf(DEFAULT_W),
      FACTOR: factorOf(DEFAULT_W),
      REQUEST_RETENTION,
      MAX_INTERVAL_DAYS,
      STABILITY_MIN,
      MIN_DIFFICULTY,
      MAX_DIFFICULTY,
      SAME_DAY_LIMIT_DAYS,
      FUZZ_RANGES,
      LEARNING_STEPS,
      decayOf,
      factorOf,
      initialState,
      review,
      isLearning,
      initStability,
      initDifficulty,
      nextStability,
      nextDifficulty,
      recallStability,
      forgetStability,
      stabilityShortTerm,
      nextIntervalDays,
      applyFuzz,
      applyEasyDays,
      powerDecay,
      retrievability
    };
  }

  /** 是否处于学习/重学步骤中（分钟级到期） */
  function isLearning(state) {
    return !!(state && state.learning);
  }

  /** 到期时刻可提取性 R（供统计/调试） */
  function retrievability(state, now, w) {
    if (!state || !state.stability || !state.last) return 1;
    const elapsedDays = Math.max(0, ((now == null ? Date.now() : now) - state.last) / DAY);
    return powerDecay(elapsedDays, state.stability, w);
  }

  return Object.assign({ createFsrs: createFsrs }, createFsrs());
});
