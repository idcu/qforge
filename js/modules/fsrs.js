/**
 * FSRS-6 调度器适配层（实现已抽到公共模块 @idcu/core-fsrs）
 *
 * 公式、21 个默认权重、初始状态/难度更新/召回与遗忘稳定度、同日（short-term）稳定度、
 * learning steps 叠加层与 opt-in fuzz 全部来自公共模块
 * （`ngm.vendor/.../packages/core/fsrs/src/core.js`，`global.__idcuFsrs`）；
 * 本层只做两件事：
 *   1. 注入 qforge 的确定性随机源：fuzz 的 `mulberry32` 取自 `QB.mulberry32`
 *      （唯一实现见 js/utils/random.js）。这里必须包一层**延迟取值**——适配层可能在
 *      random.js 之前加载（Worker 里根本没有它），取值时机要留在 `review(...)` 调用时，
 *      否则 fuzz 退化成 Math.random，`scripts/fsrs.test.mjs` 的确定性断言会红；
 *   2. 保留原有全局导出名 `QB.FSRS`，导出面与换线前**逐键一致**（29 个），调用方零改动。
 *
 * 评分 rating（FSRS 语义，1–4）：again(1) / hard(2) / good(3) / easy(4)。
 * 应用层 QB.SRS.RATINGS 使用 0–3，由 SRSStore 统一映射（+1）。
 *
 * 状态结构：{ algo:'fsrs', due, stability, difficulty, reps, lapses, last, learning? }
 * learning（可空）= 新卡首日学习步骤 / 遗忘后重学：{ step, mode:'new'|'review' }
 * 旧 SM-2 状态（无 stability 字段）首次评分时自动作为 FSRS 新卡处理（迁移，见 srs-store）；
 * 旧的 17 维 FSRS-4.5 权重与 6.x 不兼容（`fsrs-opt` 按长度自动拒绝并回落官方默认，见 SRS.md §8.5）。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  // 随机源注入：mulberry32 以「种子 → 随机源」工厂的形式按需调用，因此这里的包装
  // 只要保证调用时能取到 QB.mulberry32，就与换线前「直接调 QB.mulberry32」的序列逐位一致。
  const fsrs = global.__idcuFsrs.createFsrs({
    mulberry32: function (seed) { return QB.mulberry32(seed); }
  });

  QB.FSRS = fsrs;
})(window);
