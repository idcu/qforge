# @idcu/core-fsrs

FSRS-6 间隔重复调度器，纯函数、零依赖、零 DOM/存储。公式与 21 个默认权重逐项对齐官方 FSRS-6（py-fsrs 6.3.2 / fsrs-rs 6.6.2）。

## 入口

- ESM：`src/index.mjs`
- CJS：`src/index.cjs`（同一份 `src/core.js` 实现）
- 经典脚本：`src/core.js`（挂载 `globalThis.__idcuFsrs`）

## 用法

```js
import { review, RATINGS, DEFAULT_W, createFsrs } from '@idcu/core-fsrs';

const s1 = review(null, RATINGS.good, Date.now());      // 新卡
const s2 = review(s1, RATINGS.good, s1.due);            // 到期复习

// 需要可复现的 fuzz：注入 mulberry32 工厂
const fsrs = createFsrs({ mulberry32: (seed) => { /* 返回 [0,1) 序列 */ } });
fsrs.review(s1, RATINGS.good, s1.due, undefined, { fuzzSeed: 12345 });
```

## API

`review(prev, rating, now?, w?, opts?)` 返回新状态（不改入参）：

```js
{
  algo: 'fsrs',
  due: number,              // 下次到期时间戳
  stability: number,        // 稳定度（天，全精度）
  difficulty: number,       // 难度 1..10
  reps: number,
  lapses: number,
  last: number,
  learning?: { step, mode } // 处于 learning/relearning 时存在
}
```

- `rating`：1=again、2=hard、3=good、4=easy（越界会钳制）。
- `w`：21 个权重，缺省 `DEFAULT_W`。
- `opts.sched`：`{ requestRetention, maximumIntervalDays, learningSteps(秒), easyDays[7], fuzz, fuzzMaxDays }`，缺省走模块默认。
- `opts.fuzzSeed`：提供时启用确定性 fuzz（需通过 `createFsrs` 注入随机源）。

其余导出：`initStability`、`initDifficulty`、`nextDifficulty`、`nextStability`、`recallStability`、`forgetStability`、`stabilityShortTerm`、`nextIntervalDays`、`applyFuzz`、`applyEasyDays`、`powerDecay`、`retrievability`、`initialState`、`isLearning`、`createFsrs`，以及常量 `RATINGS`、`DEFAULT_W`、`DECAY`、`FACTOR`、`REQUEST_RETENTION`、`MAX_INTERVAL_DAYS`、`STABILITY_MIN`、`MIN_DIFFICULTY`、`MAX_DIFFICULTY`、`SAME_DAY_LIMIT_DAYS`、`FUZZ_RANGES`、`LEARNING_STEPS`。

## 随机源注入

- `createFsrs({ mulberry32 })`：提供种子工厂后，`{ fuzzSeed }` 可逐位复现；qforge 适配层即注入其原 `QB.mulberry32`。
- `createFsrs({ rand })`：无种子场景的 [0,1) 随机源。
- 默认 API（模块顶层导出）使用 `Math.random`，只影响 opt-in fuzz 的可复现性，不影响公式结果。

来源：qforge `js/modules/fsrs.js`（MIT），算法与阈值保持一致；仅把 `QB.mulberry32` 依赖改为注入。
