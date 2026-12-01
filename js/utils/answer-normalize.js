/**
 * 答案规范化（公共抽象）
 * 被「判分 / 去重 / 搜索」共同复用，避免各处各写一套。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  /**
   * 规范化字符串
   * @param {*} input
   * @param {Object} [opts]
   * @param {boolean} [opts.caseSensitive=false] 是否区分大小写
   * @param {boolean} [opts.stripSpace=true]     是否去除所有空白
   * @param {boolean} [opts.stripPunctuation=false] 是否去除标点/符号
   * @returns {string}
   */
  QB.normalizeAnswer = function normalizeAnswer(input, opts) {
    opts = opts || {};
    let s = input === null || input === undefined ? '' : String(input);
    // 全角字符 → 半角
    s = s
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ');
    if (opts.caseSensitive !== true) s = s.toLowerCase();
    if (opts.stripPunctuation) {
      // 去除 Unicode 标点与符号（含中文标点）
      s = s.replace(/[\p{P}\p{S}]/gu, '');
    }
    if (opts.stripSpace !== false) s = s.replace(/\s+/g, '');
    return s;
  };

  /**
   * 关键词归一（搜索唯一口径）：与 `QB.searchText` 完全同规则——全角→半角、忽略大小写、去空白、
   * **保留标点**。保留标点才能命中 `HTTP/2`、`C++`、`g++` 这类含符号的术语。
   */
  QB.searchKey = function searchKey(input) {
    return QB.normalizeAnswer(input, { stripPunctuation: false });
  };

  /**
   * 检索用归一文本（搜索唯一口径）：题干 + 选项 + 答案/填空/参考答案 + 解析 + 材料 + 分类 + 标签，
   * 材料题递归子问题。判分与去重基于原始文本，这里只做归一后的拼接。
   * 搜索页与仓储层关键词筛选共用本实现，避免「一处搜得到、另一处搜不到」。
   */
  QB.searchText = function searchText(q) {
    if (!q) return '';
    const parts = [
      q.question, q.analysis, q.category, (q.tags || []).join(' '),
      q.answer, q.reference_answer, q.material,
      (q.options || []).map((o) => (o.letter || '') + ' ' + (o.text || '')).join(' '),
      (q.blanks || []).map((b) => b.answer || b).join(' ')
    ];
    (q.children || []).forEach((c) => parts.push(QB.searchText(c)));
    return QB.normalizeAnswer(parts.filter(Boolean).join(' '));
  };

  const TRUE_WORDS = ['正确', '对', '√', 'v', '是', 't', 'true', 'y', 'yes', '1'];
  const FALSE_WORDS = ['错误', '错', '×', 'x', '否', 'f', 'false', 'n', 'no', '0'];

  /**
   * 判断值解析：把 正确/对/√/T/1 等统一成 boolean
   * @returns {boolean|null} null 表示无法识别
   */
  QB.parseBoolean = function parseBoolean(value) {
    if (typeof value === 'boolean') return value;
    const s = QB.normalizeAnswer(value, { stripSpace: true });
    if (TRUE_WORDS.indexOf(s) >= 0) return true;
    if (FALSE_WORDS.indexOf(s) >= 0) return false;
    return null;
  };

  /**
   * 字母/选项标识串归一：去重、排序、大写。'ba'→'AB'；['A','B']→'AB'
   * Q-M13：不再只认 A–Z。圈码 ①-⑳、⑴-⒇、Ⓐ-Ⓩ、⒜-⒵，全角 Ａ-Ｚ/１-９，数字 1-9，
   * 以及甲乙丙丁…都按原字符保留（只做大写/去重/排序），而不是静默丢弃。
   * 旧实现把非 A–Z 选项标识归一为空串：单选题「答案 ① / 选项 ①」恒判错，contentHash 也随之退化。
   */
  const LETTER_CH = /[A-Z1-9\u2460-\u2473\u2474-\u2487\u249C-\u24B5\u24B6-\u24E9\uFF21-\uFF3A\uFF11-\uFF19甲乙丙丁戊己庚辛壬癸]/g;
  QB.normalizeLetters = function normalizeLetters(value) {
    let arr;
    if (Array.isArray(value)) arr = value.map((v) => String(v));
    else arr = String(value === null || value === undefined ? '' : value).split('');
    const set = new Set();
    arr.forEach((v) => {
      const m = String(v).toUpperCase().match(LETTER_CH);
      if (m) m.forEach((c) => set.add(c));
    });
    return Array.from(set).sort().join('');
  };
})(window);