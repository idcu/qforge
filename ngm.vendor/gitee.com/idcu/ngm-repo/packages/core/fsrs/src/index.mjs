/* @idcu/core-fsrs —— ESM 入口（读取 UMD 挂到 globalThis 的实现） */
import './core.js';

const U = globalThis.__idcuFsrs;
if (!U) throw new Error('@idcu/core-fsrs: core.js 未正确加载');

export const {
  createFsrs,
  RATINGS, DEFAULT_W, DECAY, FACTOR, REQUEST_RETENTION, MAX_INTERVAL_DAYS,
  STABILITY_MIN, MIN_DIFFICULTY, MAX_DIFFICULTY, SAME_DAY_LIMIT_DAYS,
  FUZZ_RANGES, LEARNING_STEPS,
  decayOf, factorOf, initialState, review, isLearning, initStability, initDifficulty,
  nextStability, nextDifficulty, recallStability, forgetStability, stabilityShortTerm,
  nextIntervalDays, applyFuzz, applyEasyDays, powerDecay, retrievability
} = U;

export default U;
