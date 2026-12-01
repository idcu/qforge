import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createFsrs, review as defaultReview, RATINGS, DEFAULT_W, FUZZ_RANGES
} from '../src/index.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../src/index.cjs');

const DAY = 24 * 3600 * 1000;
const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 9, 13, 0, 0, 0);
const EPS = 1e-9;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const F = createFsrs({ mulberry32 });
const R = F.RATINGS;
const W = F.DEFAULT_W;
const review = F.review;
const ORACLE_W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001,
  1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729,
  0.5425, 0.0912, 0.0658, 0.1542];

function approx(a, b, msg) {
  assert.ok(Math.abs(a - b) <= EPS, msg + '（期望≈ ' + b + '，实际 ' + a + '）');
}

test('CJS 入口与默认 API 可用', () => {
  assert.equal(typeof cjs.createFsrs, 'function');
  assert.equal(cjs.RATINGS, RATINGS);
  assert.equal(cjs.DEFAULT_W, DEFAULT_W);
  const s = defaultReview(null, RATINGS.good, T0);
  assert.equal(s.algo, 'fsrs');
  assert.equal(s.stability, 2.3065);
});

test('常量与官方默认权重（21 个）', () => {
  assert.equal(W.length, 21);
  assert.equal(JSON.stringify(W), JSON.stringify(ORACLE_W));
  approx(F.DECAY, -0.1542, 'DECAY = -w20');
  approx(F.FACTOR, 0.9803464944134797, 'FACTOR = 0.9^(1/DECAY) - 1');
  assert.equal(F.REQUEST_RETENTION, 0.9);
  assert.equal(F.STABILITY_MIN, 0.001);
  assert.equal(F.MAX_INTERVAL_DAYS, 36500);
  assert.equal(F.SAME_DAY_LIMIT_DAYS, 1);
  assert.equal(JSON.stringify(F.FUZZ_RANGES.map((x) => [x.start, x.end, x.factor])),
    JSON.stringify([[2.5, 7, 0.15], [7, 20, 0.1], [20, Infinity, 0.05]]));
});

test('衰减校准 R(S,S)=0.9 与自定义 w20', () => {
  [1, 2.3065, 10, 100, 36500].forEach((s) => {
    approx(F.powerDecay(s, s, W), 0.9, 'R(S,S)=0.9（S=' + s + '）');
  });
  const wCustom = W.map((v, i) => (i === 20 ? 0.5 : v));
  approx(F.decayOf(wCustom), -0.5, 'decayOf(w20=0.5)');
  approx(F.factorOf(wCustom), 19 / 81, 'factorOf(w20=0.5)');
  approx(F.powerDecay(10, 10, wCustom), 0.9, '自定义衰减 R(S,S)=0.9');
  assert.notEqual(F.powerDecay(30, 10, wCustom), F.powerDecay(30, 10, W));
});

test('间隔反解：整日取整与上限', () => {
  assert.equal(F.nextIntervalDays(10, 0.9, W), 10);
  assert.equal(F.nextIntervalDays(2.4, 0.9, W), 2);
  assert.equal(F.nextIntervalDays(0.4, 0.9, W), 1);
  assert.equal(F.nextIntervalDays(1e9, 0.9, W), 36500);
  assert.ok(F.nextIntervalDays(10, 0.8, W) > F.nextIntervalDays(10, 0.9, W));
});

test('初始难度/稳定度黄金对照', () => {
  approx(F.initDifficulty(R.again, W), 6.4133, 'D₀(again)');
  approx(F.initDifficulty(R.hard, W), 5.112170705601056, 'D₀(hard)');
  approx(F.initDifficulty(R.good, W), 2.118103970459016, 'D₀(good)');
  approx(F.initDifficulty(R.easy, W), 1.0, 'D₀(easy) 钳制');
  approx(F.initDifficulty(R.easy, W, false), -4.771630703161737, '未钳制 D₀(easy)');
  assert.equal(JSON.stringify([1, 2, 3, 4].map((g) => F.initStability(g, W))),
    JSON.stringify([0.212, 1.2931, 2.3065, 8.2956]));
});

test('难度更新黄金对照与均值回归', () => {
  const want = [8.341762369296838, 6.665995369296838, 4.9902283692968386, 3.3144613692968385];
  [R.again, R.hard, R.good, R.easy].forEach((r, i) => {
    approx(F.nextDifficulty(5, r, W), want[i], 'D′(5, rating' + (i + 1) + ')');
  });
  let d = 9;
  for (let i = 0; i < 3000; i++) d = F.nextDifficulty(d, R.good, W);
  assert.equal(d, 1);
});

test('召回/遗忘/同日稳定度黄金对照', () => {
  approx(F.recallStability(5, 10, 0.9, R.good, W), 32.02672948198672, 'S′_r(good)');
  assert.equal(F.recallStability(5, 10, 1, R.good, W), 10);
  approx(F.recallStability(5, 10, 0.9, R.hard, W), 23.246875110466814, 'S′_r(hard)');
  approx(F.recallStability(5, 10, 0.9, R.easy, W), 51.253861646812936, 'S′_r(easy)');
  approx(F.forgetStability(5, 10, 0.9, W), 1.3919869729546932, 'S′_f');
  const wantShort = [3.051248935571638, 5.249070397986062, 10.0, 15.534307947166699];
  [R.again, R.hard, R.good, R.easy].forEach((r, i) => {
    approx(F.stabilityShortTerm(10, r, W), wantShort[i], 'S′_s(rating' + (i + 1) + ')');
  });
  // 0.1.2 修正：max(…, 1) 只对 G≥3 生效（此前对 G≥2 生效，hard 被抬到 S=10，与 good 同值）
  const short = [R.again, R.hard, R.good, R.easy].map((r) => F.stabilityShortTerm(10, r, W));
  assert.ok(short[1] < short[2], '同日 hard 严格小于 good（' + short[1] + ' < ' + short[2] + '）');
  assert.ok(short[0] < short[1] && short[1] < short[2] && short[2] < short[3],
    '同日 again < hard < good < easy 单调');
});

test('nextStability 统一入口', () => {
  const dGood = F.nextDifficulty(5, R.good, W);
  approx(F.nextStability(dGood, 10, 0.9, R.good, W),
    F.recallStability(dGood, 10, 0.9, R.good, W), 'G≥2 走召回');
  const dAgain = F.nextDifficulty(5, R.again, W);
  approx(F.nextStability(dAgain, 10, 0.9, R.again, W),
    F.forgetStability(dAgain, 10, 0.9, W), 'G=1 走遗忘');
  assert.ok(F.nextStability(5, 1e-6, 0.9, R.again, W) >= F.STABILITY_MIN);
});

test('端到端：新卡首次评分', () => {
  const a = review(null, R.again, T0);
  const g = review(null, R.good, T0);
  const e = review(null, R.easy, T0);
  assert.equal(a.stability, 0.212);
  assert.equal(g.stability, 2.3065);
  assert.equal(e.stability, 8.2956);
  approx(g.difficulty, 2.118103970459016, 'good 初始难度');
  assert.equal(a.reps, 1);
  assert.equal(a.lapses, 1);
  assert.equal(g.lapses, 0);
  assert.ok(g.learning && g.learning.step === 1);
  assert.equal(g.due - g.last, 10 * MIN);
  assert.ok(!e.learning);
  assert.equal((e.due - e.last) / DAY, 8);
});

test('learning steps 与 relearning', () => {
  let st = review(null, R.again, T0);
  assert.equal(st.learning.step, 0);
  assert.equal(st.due - T0, MIN);
  st = review(st, R.again, st.due);
  assert.equal(st.learning.step, 0);
  assert.equal(st.lapses, 1);
  st = review(st, R.good, st.due);
  assert.equal(st.learning.step, 1);
  assert.equal(st.due - st.last, 10 * MIN);
  st = review(st, R.hard, st.due);
  assert.equal(st.learning.step, 1);
  const grad = review(st, R.good, st.due);
  assert.ok(!grad.learning);
  assert.equal(grad.stability, 2.3065);

  let r = review(null, R.good, T0);
  r = review(r, R.good, r.due);
  const lapse = review(r, R.again, r.due);
  assert.equal(lapse.learning.mode, 'review');
  assert.equal(lapse.lapses, r.lapses + 1);
  assert.ok(lapse.stability < r.stability);
  r = review(lapse, R.good, lapse.due);
  assert.equal(r.learning.step, 1);
  const rgrad = review(r, R.good, r.due);
  assert.ok(!rgrad.learning);
  assert.equal(rgrad.stability, lapse.stability);
});

test('同日复习走 short-term 稳定度', () => {
  const prev = { algo: 'fsrs', stability: 10, difficulty: 5, reps: 3, lapses: 0, last: T0 };
  const sw = review(prev, R.easy, T0 + 0.5 * DAY);
  approx(sw.stability, F.stabilityShortTerm(10, R.easy, W), '同日 easy');
  approx(sw.difficulty, F.nextDifficulty(5, R.easy, W), '同日难度照常更新');
  assert.equal(review(prev, R.good, T0 + 0.5 * DAY).stability, 10);
  const lg = review(prev, R.good, T0 + DAY);
  const dG = F.nextDifficulty(5, R.good, W);
  approx(lg.stability, F.recallStability(dG, 10, F.powerDecay(1, 10, W), R.good, W),
    'elapsed=1 天走召回');
});

test('同日 hard 走短期公式而不被抬到 S（0.1.2 / Q-M07）', () => {
  const prev = { algo: 'fsrs', stability: 10, difficulty: 5, reps: 3, lapses: 0, last: T0 };
  const hard = review(prev, R.hard, T0 + 0.5 * DAY);
  approx(hard.stability, 5.249070397986062, '同日 hard（S=10）');
  const good = review(prev, R.good, T0 + 0.5 * DAY);
  assert.equal(good.stability, 10, '同日 good 仍下限到 S=10');
  assert.ok(hard.stability < good.stability, '同日 hard < good');
  approx(hard.difficulty, F.nextDifficulty(5, R.hard, W), '同日 hard 难度照常更新');
});

test('历史 reps/lapses 为 NaN 时归零起算（0.1.2 / Q-L11）', () => {
  const bad = { algo: 'fsrs', stability: 10, difficulty: 5, reps: NaN, lapses: NaN, last: T0 };
  const out = review(bad, R.good, T0 + 3 * DAY, W);
  assert.equal(out.reps, 1, 'reps=NaN 按 0 起算 → 1');
  assert.equal(out.lapses, 0, 'lapses=NaN 归零');
  assert.ok(Number.isFinite(out.stability) && Number.isFinite(out.difficulty));

  const badLapse = review(bad, R.again, T0 + 3 * DAY, W);
  assert.equal(badLapse.reps, 1, 'again：reps 同样从 0 起算');
  assert.equal(badLapse.lapses, 1, 'again：lapses 从 0 起算 +1');

  const learn = { algo: 'fsrs', stability: 1, difficulty: 5, reps: NaN, lapses: NaN, last: T0,
    learning: { step: 0, mode: 'new' } };
  const out2 = review(learn, R.good, T0 + MIN, W);
  assert.ok(Number.isFinite(out2.reps), 'learning 分支不传播 NaN');
  assert.equal(out2.reps, 1);
});

test('时钟回拨按长期公式而非同日复习（0.1.2 / Q-L11）', () => {
  const future = { algo: 'fsrs', stability: 10, difficulty: 5, reps: 3, lapses: 0, last: T0 + 2 * DAY };
  const back = review(future, R.good, T0, W);
  const dG = F.nextDifficulty(5, R.good, W);
  approx(back.stability, F.recallStability(dG, 10, F.powerDecay(1, 10, W), R.good, W),
    '回拨视为隔了 1 天 → 召回公式');
  assert.ok(back.stability > future.stability, '稳定度增长而非被夹成同日');
  assert.equal(back.last, T0, 'last 重设为当前时间（不把未来时间继续下传）');
});

test('连续 good、again 与逾期复习', () => {
  let st = review(null, R.good, T0);
  st = review(st, R.good, st.due);
  let prevS = st.stability;
  let prevI = (st.due - st.last) / DAY;
  for (let i = 0; i < 3; i++) {
    st = review(st, R.good, st.due);
    assert.ok(st.stability > prevS, '稳定度增长');
    assert.ok((st.due - st.last) / DAY >= prevI, '间隔不缩短');
    prevS = st.stability;
    prevI = (st.due - st.last) / DAY;
  }
  assert.equal(st.reps, 5);

  const g = review(review(null, R.good, T0), R.good, T0 + 10 * MIN);
  const late = review(g, R.good, g.due + 30 * DAY);
  const onTime = review(g, R.good, g.due);
  assert.ok(late.stability > onTime.stability, '逾期复习提升更大');
});

test('难度钳制、确定性与旧 SM-2 迁移', () => {
  let d = review(null, R.easy, T0);
  for (let i = 0; i < 20; i++) d = review(d, R.easy, d.due);
  assert.ok(d.difficulty >= 1 && d.difficulty <= 10);
  const a = review(null, R.good, T0);
  const b = review(null, R.good, T0);
  assert.equal(JSON.stringify(a), JSON.stringify(b));

  const legacy = { due: T0, interval: 3, ease: 2.3, reps: 2, lapses: 0, last: T0 - 3 * DAY };
  const mig = review(legacy, R.good, T0);
  assert.equal(mig.stability, 2.3065);
  assert.equal(mig.reps, 1);
  assert.equal(mig.algo, 'fsrs');
  assert.equal(review(null, 9, T0).stability, review(null, R.easy, T0).stability);
  assert.equal(review(null, 0, T0).stability, review(null, R.again, T0).stability);
});

test('fuzz：默认关闭、区间、种子可复现与不同种子', () => {
  const plain = review(null, R.good, T0);
  const noSeed = review(null, R.good, T0, W, {});
  assert.equal(JSON.stringify(plain), JSON.stringify(noSeed));

  assert.equal(F.applyFuzz(2, 0.999), 2);
  assert.equal(F.applyFuzz(1, 0.5, 0), 1);
  const seen = new Set();
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 512; i++) {
    const v = F.applyFuzz(10, () => i / 512);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
    seen.add(v);
  }
  assert.ok(lo >= 8 && hi <= 13, '抖动区间 [' + lo + ',' + hi + ']');
  assert.ok(seen.size >= 4);
  assert.ok(seen.has(8) && seen.has(12));

  const p = { algo: 'fsrs', stability: 10, difficulty: 5, reps: 3, lapses: 0, last: T0 };
  const f1 = review(p, R.good, T0 + 10 * DAY, W, { fuzzSeed: 12345 });
  const f2 = review(p, R.good, T0 + 10 * DAY, W, { fuzzSeed: 12345 });
  assert.equal(JSON.stringify(f1), JSON.stringify(f2));
  assert.equal(f1.stability, review(p, R.good, T0 + 10 * DAY, W).stability);
  const baseIvl = (review(p, R.good, T0 + 10 * DAY, W).due - (T0 + 10 * DAY)) / DAY;
  const ivlFuzz = (f1.due - (T0 + 10 * DAY)) / DAY;
  let delta = 1;
  FUZZ_RANGES.forEach((x) => { delta += x.factor * Math.max(Math.min(baseIvl, x.end) - x.start, 0); });
  assert.ok(Number.isInteger(ivlFuzz) && Math.abs(ivlFuzz - baseIvl) <= Math.ceil(delta) + 1);
  const diffs = new Set();
  for (let s = 1; s <= 40; s++) {
    diffs.add((review(p, R.good, T0 + 10 * DAY, W, { fuzzSeed: s }).due - (T0 + 10 * DAY)) / DAY);
  }
  assert.ok(diffs.size >= 2, '不同 seed 产生不同间隔');
});

test('createFsrs 的 rand 注入与 sched 参数', () => {
  let n = 0;
  const R2 = createFsrs({ rand: () => ((n++ % 10) / 10) });
  const p = { algo: 'fsrs', stability: 10, difficulty: 5, reps: 3, lapses: 0, last: T0 };
  const out = R2.review(p, R2.RATINGS.good, T0 + 10 * DAY, undefined, { fuzzSeed: 7 });
  assert.ok(Number.isInteger((out.due - (T0 + 10 * DAY)) / DAY));

  const a = review(p, R.good, T0 + 10 * DAY, W, { sched: { requestRetention: 0.8 } });
  const b = review(p, R.good, T0 + 10 * DAY, W);
  assert.ok((a.due - (T0 + 10 * DAY)) / DAY >= (b.due - (T0 + 10 * DAY)) / DAY);

  const capped = review(p, R.good, T0 + 10 * DAY, W, {
    sched: { requestRetention: 0.8, maximumIntervalDays: 5 }
  });
  assert.equal((capped.due - (T0 + 10 * DAY)) / DAY, 5);
});
