/**
 * 历史记录（领域模块，薄封装 ProgressRepository）
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  QB.History = {
    async list(bankId) {
      return QB.DB.progress.historyList(bankId);
    },

    async add(record) {
      return QB.DB.progress.historyAdd(record);
    },

    /** 局部更新一次记录（交卷后自评回写成绩）；返回更新后的记录或 null */
    async update(id, patch) {
      return QB.DB.progress.historyUpdate(id, patch);
    },

    async remove(id) {
      return QB.DB.progress.historyRemove(id);
    },

    async clear(bankId) {
      return QB.DB.progress.historyClear(bankId);
    },

    /** 汇总统计（唯一口径：委托 QB.Statistics.overview，避免两套「平均正确率」定义） */
    async stats(bankId) {
      const records = await QB.DB.progress.historyList(bankId);
      if (!records.length) {
        return { total: 0, avgScore: 0, avgAccuracy: 0, bestScore: 0 };
      }
      const o = QB.Statistics.overview(records);
      return { total: o.totalQuizzes, avgScore: o.avgScore, avgAccuracy: o.avgAccuracy, bestScore: o.bestScore };
    }
  };
})(window);