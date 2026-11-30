/**
 * 统计分析（基于历史记录 + 当前答题结果）
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  QB.Statistics = {
    /** 历史总览 */
    overview(records) {
      const list = records || [];
      if (!list.length) {
        return { totalQuizzes: 0, totalAnswered: 0, totalCorrect: 0, avgScore: 0, avgAccuracy: 0, bestScore: 0 };
      }
      let answered = 0;
      let correct = 0;
      let scoreSum = 0;
      let accSum = 0;
      let best = 0;
      list.forEach((r) => {
        answered += r.total || 0;
        correct += r.correct || 0;
        scoreSum += r.score || 0;
        accSum += r.accuracy || 0;
        if ((r.score || 0) > best) best = r.score || 0;
      });
      return {
        totalQuizzes: list.length,
        totalAnswered: answered,
        totalCorrect: correct,
        avgScore: Math.round(scoreSum / list.length),
        avgAccuracy: Math.round(accSum / list.length),
        bestScore: best
      };
    },

    /**
     * 各题型表现（依赖历史记录里的 byType；正确率走 Helpers.accuracyOf 唯一口径）。
     * 旧记录行没有 partial/wrong 字段：按 total-correct 归一为错误，保持旧显示值，不重算历史。
     */
    typePerformance(records) {
      const agg = {};
      QB.CONFIG.TYPES.forEach((t) => { agg[t] = { type: t, correct: 0, partial: 0, wrong: 0, total: 0 }; });
      (records || []).forEach((r) => {
        const bt = r.byType || {};
        QB.CONFIG.TYPES.forEach((t) => {
          const row = bt[t];
          if (!row) return;
          agg[t].correct += row.correct || 0;
          agg[t].partial += row.partial || 0;
          agg[t].total += row.total || 0;
          agg[t].wrong += row.wrong != null
            ? row.wrong
            : Math.max(0, (row.total || 0) - (row.correct || 0) - (row.partial || 0));
        });
      });
      return QB.CONFIG.TYPES
        .map((t) => Object.assign(agg[t], {
          accuracy: QB.Helpers.accuracyOf(agg[t])
        }))
        .filter((x) => x.total > 0);
    },

    /** 自然日 0 点（运行环境本地时区；唯一实现见 QB.Time） */
    _dayStart(ts) {
      return QB.Time.dayStart(ts);
    },

    /**
     * 日历日序：按本地年月日折算成整数序号。
     * 不能用 (dayStart - start) / 86400000：DST 时区里相邻两天相差 23/25 小时，
     * 商会是小数，把当日计数写进数组的非下标属性（表现就是丢格、future 标记错位）。
     */
    _dayOrdinal(ts) {
      const d = new Date(this._dayStart(ts));
      return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / (24 * 60 * 60 * 1000));
    },

    /** 从该日 0 点起加 n 个日历日（跨 DST 仍是同一本地 0 点，而不是 ±n×24h） */
    _dayAdd(ts, days) {
      const d = new Date(this._dayStart(ts));
      d.setDate(d.getDate() + days);
      return this._dayStart(d.getTime());
    },

    /** 该自然日所在周的周一 0 点 */
    _mondayStart(ts) {
      const d = new Date(this._dayStart(ts));
      const wd = (d.getDay() + 6) % 7; // 周一=0
      d.setDate(d.getDate() - wd);
      return d.getTime();
    },

    /** 答题量 → 热力等级 0..4（固定阈值，跨用户可比） */
    activityLevel(count) {
      if (!count) return 0;
      if (count < 10) return 1;
      if (count < 30) return 2;
      if (count < 60) return 3;
      return 4;
    },

    /**
     * 近 N 周日答题热力（纯函数，周一为列首对齐 GitHub 风）
     * 下标一律用日历日序（`_dayOrdinal`），DST 时区下不产生小数下标、不丢格。
     * @param {Array} records 历史记录（按 correct+wrong 统计当日答题量）
     * @returns {{weeks:number, cells:Array<{ts:number,count:number,level:number,future:boolean}>}}
     */
    dailyActivity(records, weeks, now) {
      const w = Math.max(1, Math.min(52, weeks || 12));
      const end = this._dayStart(now == null ? Date.now() : now);
      const start = this._mondayStart(this._dayAdd(end, -(w - 1) * 7));
      const total = w * 7;
      const counts = new Array(total).fill(0);
      const startOrd = this._dayOrdinal(start);
      const todayIdx = this._dayOrdinal(end) - startOrd;
      (records || []).forEach((r) => {
        if (!r.createdAt) return;
        const idx = this._dayOrdinal(r.createdAt) - startOrd;
        if (idx >= 0 && idx < total) counts[idx] += (r.correct || 0) + (r.wrong || 0);
      });
      const cells = counts.map((count, i) => ({
        ts: this._dayAdd(start, i),
        count: count,
        level: this.activityLevel(count),
        future: i > todayIdx
      }));
      return { weeks: w, cells: cells, start: start, end: end };
    },

    /** 依据表现给出学习建议 */
    suggestions(perf) {
      const out = [];
      if (!perf || !perf.length) return ['还没有足够的答题数据，先去练习一下吧。'];
      const weakest = perf.slice().sort((a, b) => a.accuracy - b.accuracy)[0];
      if (weakest && weakest.accuracy < 60) {
        out.push('「' + QB.typeLabel(weakest.type) + '」正确率偏低（' + weakest.accuracy + '%），建议重点复习。');
      }
      const strongest = perf.slice().sort((a, b) => b.accuracy - a.accuracy)[0];
      if (strongest && strongest.accuracy >= 90) {
        out.push('「' + QB.typeLabel(strongest.type) + '」掌握良好（' + strongest.accuracy + '%），继续保持。');
      }
      if (!out.length) out.push('整体表现稳定，建议加大练习量巩固记忆。');
      return out;
    },

    /**
     * 逐题作答聚合（C010）：只读现有 revlog，不新增进度键。
     * 正确 = 评分 >= good（FSRS log 的 r：1=again / 2=hard / 3=good / 4=easy）；
     * hard 计入作答但不计正确，与「正确率」一词的用户直觉一致。
     * @param {Array<{t,h,r,b}>} revlog 评分日志
     * @param {string} [bankId] 只统计该题库（缺省统计全部）
     * @returns {Map<string,{answered:number,correct:number,accuracy:number}>}
     */
    reviewStats(revlog, bankId) {
      const out = new Map();
      const minGood = QB.FSRS.RATINGS.good;
      (revlog || []).forEach((e) => {
        if (!e || typeof e.h !== 'string') return;
        if (bankId && e.b !== bankId) return;
        let s = out.get(e.h);
        if (!s) { s = { answered: 0, correct: 0, accuracy: 0 }; out.set(e.h, s); }
        s.answered += 1;
        if (Number(e.r) >= minGood) s.correct += 1;
      });
      out.forEach((s) => { s.accuracy = s.answered ? (s.correct / s.answered) * 100 : 0; });
      return out;
    }
  };
})(window);