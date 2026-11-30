/**
 * 搜索与筛选（公共抽象）
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  /**
   * 检索文本按题目对象身份缓存（唯一实现见 QB.searchText）。
   * 搜索页每次按键都在同一批 `State.allQuestions` 对象上重过滤，缓存后只为「首次见到的题目」
   * 付归一成本；仓储层编辑是整体替换对象（update/create 生成新对象），不存在原地改字段后
   * 复用同一引用的情况。需要整体作废时调用 `clearCache()`。
   */
  let memo = new WeakMap();
  const cacheStats = { built: 0, hits: 0 };

  function haystack(q) {
    if (!q || typeof q !== 'object') return QB.searchText(q);
    const hit = memo.get(q);
    if (hit !== undefined) {
      cacheStats.hits++;
      return hit;
    }
    const text = QB.searchText(q);
    memo.set(q, text);
    cacheStats.built++;
    return text;
  }

  QB.SearchFilter = {
    haystack,
    /** 清空检索文本缓存（题目被原地改写后手动调用） */
    clearCache() {
      memo = new WeakMap();
      cacheStats.built = 0;
      cacheStats.hits = 0;
    },
    /** 缓存读数（测试用）：built=归一计算次数，hits=命中次数 */
    cacheStats() {
      return { built: cacheStats.built, hits: cacheStats.hits };
    },
    /** 关键词匹配（题干/选项/答案/参考答案/解析/材料/分类/标签；材料题递归子问题） */
    search(questions, keyword) {
      const kw = QB.searchKey(keyword);
      if (!kw) return (questions || []).slice();
      return (questions || []).filter((q) => haystack(q).indexOf(kw) >= 0);
    },

    /** 组合筛选（criteria.tag：单标签；criteria.tags：标签数组，命中任一即可） */
    filter(questions, criteria) {
      criteria = criteria || {};
      let list = (questions || []).slice();
      if (criteria.type) list = list.filter((q) => q.type === criteria.type);
      if (criteria.category) list = list.filter((q) => (q.category || '') === criteria.category);
      const wanted = criteria.tags || (criteria.tag ? [criteria.tag] : null);
      if (wanted && wanted.length) {
        list = list.filter((q) => wanted.some((t) => (q.tags || []).indexOf(t) >= 0));
      }
      if (criteria.keyword) list = this.search(list, criteria.keyword);
      return list;
    },

    /** 关键词高亮（返回安全的 HTML） */
    highlight(text, keyword) {
      const safe = QB.escapeHtml(text || '');
      const kw = String(keyword || '').trim();
      if (!kw) return safe;
      const esc = QB.escapeHtml(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try {
        return safe.replace(new RegExp(esc, 'gi'), (m) => '<span class="hl">' + m + '</span>');
      } catch (e) {
        return safe;
      }
    },

    /** 题库中出现的分类列表 */
    categories(questions) {
      const set = new Set();
      (questions || []).forEach((q) => { if (q.category) set.add(q.category); });
      return Array.from(set).sort();
    },

    /** 题库中出现的全部标签列表（排序去重） */
    tags(questions) {
      const set = new Set();
      (questions || []).forEach((q) => (q.tags || []).forEach((t) => set.add(t)));
      return Array.from(set).sort();
    }
  };
})(window);