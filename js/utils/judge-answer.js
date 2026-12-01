/**
 * 判分策略表（公共抽象）
 * 所有题型判分统一走这里；quiz-engine / statistics 不再各写 if-else。
 * 返回：{ isCorrect: boolean|null, correctAnswer: string, userAnswer: string, detail: any }
 *   - isCorrect === null 表示需人工自评（简答题）
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const nz = QB.normalizeAnswer;
  const nl = QB.normalizeLetters;
  // 判断值解析统一复用公共实现 QB.parseBoolean，避免重复定义
  const toBool = QB.parseBoolean;

  /** 若 value 是选项字母，则用选项文本解析判断值（判分与 contentHash 语义归一共用） */
  function resolveJudge(value, options) {
    let v = toBool(value);
    if (v !== null) return v;
    const letter = nl(value);
    if (letter && Array.isArray(options)) {
      const opt = options.find((o) => String(o.letter).toUpperCase() === letter);
      if (opt) v = toBool(opt.text);
    }
    return v;
  }
  /** 公共导出：把 判断答案（布尔/对/错/选项字母文本）解析为 boolean，无法识别返回 null */
  QB.resolveJudgeValue = resolveJudge;

  const Strategies = {
    /** 判断题 */
    judge(question, userAnswer) {
      const correctBool = resolveJudge(question.answer, question.options);
      const userBool = resolveJudge(userAnswer, question.options);
      const correctAnswer = correctBool === true ? '正确' : correctBool === false ? '错误' : String(question.answer || '');
      const userStr = userBool === true ? '正确' : userBool === false ? '错误' : String(userAnswer || '');
      /* C019：非法布尔答案不再静默判错（P2-09）。
       * - 题干答案非法（数据损坏/导入错误）：isCorrect=null（待人工），不写错题、不计入统计；
       * - 用户未作答（空/缺省）：仍按错处理，保持考试计分语义（空答不应因 pending 免罚）；
       * - 用户作答非法（非 对/错/选项字母文本，如损坏的旧数据）：isCorrect=null（待人工），
       *   不写错题/统计；ResultPolicy 已按 null 排除在已判定与错误之外。 */
      const blank = userAnswer === undefined || userAnswer === null
        || (typeof userAnswer === 'string' && userAnswer.trim() === '');
      let isCorrect;
      if (correctBool === null) isCorrect = null;
      else if (blank) isCorrect = false;
      else if (userBool === null) isCorrect = null;
      else isCorrect = correctBool === userBool;
      return {
        isCorrect: isCorrect,
        correctAnswer,
        userAnswer: userStr,
        detail: null
      };
    },

    /** 单选题 */
    single(question, userAnswer) {
      const correct = nl(question.answer);
      const user = nl(userAnswer);
      return { isCorrect: !!user && user === correct, correctAnswer: correct, userAnswer: user, detail: null };
    },

    /** 多选题：集合相等（乱序也算对） */
    multi(question, userAnswer) {
      const correct = nl(question.answer);
      const user = nl(userAnswer);
      return { isCorrect: !!user && user === correct, correctAnswer: correct, userAnswer: user, detail: null };
    },

    /**
     * 不定项选择：答案可能是 1～多个
     *   全对   → isCorrect=true
     *   少选（所选均正确但不全，且非空）→ isCorrect=false 且 partial=true（半分）
     *   多选/错选/未选 → isCorrect=false（0 分）
     */
    indefinite(question, userAnswer) {
      const correctArr = nl(question.answer).split('').filter(Boolean);
      const userArr = nl(userAnswer).split('').filter(Boolean);
      const correctSet = new Set(correctArr);
      const userSet = new Set(userArr);
      let wrongPick = 0;
      userArr.forEach((L) => { if (!correctSet.has(L)) wrongPick++; });
      const hitAll = correctArr.length > 0 && correctArr.every((L) => userSet.has(L));
      const isCorrect = hitAll && wrongPick === 0 && userArr.length === correctArr.length;
      const partial = !isCorrect && wrongPick === 0 && userArr.length > 0 && userArr.length < correctArr.length;
      return {
        isCorrect: isCorrect,
        partial: partial,
        correctAnswer: correctArr.join(''),
        userAnswer: userArr.join(''),
        detail: { wrongPick: wrongPick, hit: userArr.filter((L) => correctSet.has(L)).length, total: correctArr.length }
      };
    },

    /** 填空题：逐个空比对（支持 accept 备选答案） */
    fill(question, userAnswer) {
      const blanks = question.blanks || [];
      const answers = Array.isArray(userAnswer) ? userAnswer : [userAnswer];
      // Q-M12：题目自身没有可比对空（数据缺失/导入错误）时无法自动判分。
      // 旧实现 `allCorrect = blanks.length > 0` 让它恒为 false → 无论怎么答都判错、
      // 写错题、进统计。现在与 essay 同口径交还自评（isCorrect=null），
      // 由 ResultPolicy 归为 pending（不计错、不回流 FSRS）。
      if (!blanks.length) {
        return {
          isCorrect: null,
          correctAnswer: QB.AnswerText.joinBlanks(blanks),
          userAnswer: answers.map((a) => (a === undefined ? '' : a)).join('；'),
          detail: []
        };
      }
      let allCorrect = true;
      const detail = blanks.map((blank, i) => {
        const user = answers[i] === undefined || answers[i] === null ? '' : String(answers[i]);
        const candidates = [blank.answer].concat(blank.accept || []).map((c) => nz(c));
        const ok = user.trim() !== '' && candidates.indexOf(nz(user)) >= 0;
        if (!ok) allCorrect = false;
        return { index: i, user, expected: blank.answer, isCorrect: ok };
      });
      return {
        isCorrect: allCorrect,
        correctAnswer: QB.AnswerText.joinBlanks(blanks),
        userAnswer: answers.map((a) => (a === undefined ? '' : a)).join('；'),
        detail
      };
    },

    /** 简答题：不自动判分，交还自评 */
    essay(question, userAnswer) {
      return {
        isCorrect: null,
        correctAnswer: question.reference_answer || '',
        userAnswer: String(userAnswer || ''),
        detail: null
      };
    }
  };

  /** 小问分值上限（编辑器/导入/存储的统一校验边界，见 M4） */
  const CHILD_SCORE_MAX = 100;

  /**
   * 小问自带分值归一（公共抽象）：整数 1..100；空/非法/≤0 → 0（表示未设置）。
   * 编辑器、导入适配器、存储与导出共用，禁止各自 Math.round/clamp。
   */
  function normalizeChildScore(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(CHILD_SCORE_MAX, n);
  }
  QB.normalizeChildScore = normalizeChildScore;

  /**
   * 小问/单题每题分值（公共抽象）：本场「按题型分值」**仅在显式设置时**优先，
   * 其次题目自带分（children[*].score），最后回落全局默认。
   * 材料题整题满分 = 各小问按此口径累加（复用此函数，语义唯一）。
   * @param {Object} q 题目（材料题子问题或普通题）
   * @param {Object} [opts] { pointOf(type) => number, useTypePoints?: boolean }
   *   useTypePoints=true 表示本场对题型分值做了显式覆盖（空/未传=按题目分值）
   */
  function childPoints(q, opts) {
    if (q && opts && opts.useTypePoints && typeof opts.pointOf === 'function') {
      const p = Number(opts.pointOf(q.type));
      if (p > 0) return p;
    }
    const own = normalizeChildScore(q && q.score);
    if (own > 0) return own;
    return (QB.CONFIG && QB.CONFIG.POINTS_PER_CORRECT) || 10;
  }
  QB.childPoints = childPoints;
  QB.CHILD_SCORE_MAX = CHILD_SCORE_MAX;

  /**
   * 材料题（综合题）：逐小问判分并聚合
   * userAnswer 为与 children 等长的数组（元素为各小问题型既有作答形状）；
   * 引擎自评重算/考试强制计错复用 aggregateMaterial。
   * 材料题小问判定 → 聚合结果（引擎自评重算/考试强制计错也复用此函数）
   * @param {Array<{isCorrect:boolean|null,partial?:boolean,score:number,earned:number}>} childResults
   * @returns {{isCorrect:boolean|null, partial:boolean, points:{max:number,earned:number}}}
   */
  function aggregateMaterial(childResults) {
    // Q-M11：空材料题（无小问）没有可判分内容，0/0 不能落到「全对」分支。
    // 旧实现 max=0/earned=0/hasNull=false → isCorrect=true，等于给用户满分并让 FSRS 记成功。
    if (!childResults.length) {
      return { isCorrect: false, partial: false, points: { max: 0, earned: 0 } };
    }
    let hardError = false;
    let partial = false;
    let hasNull = false;
    let earned = 0;
    let max = 0;
    childResults.forEach((v) => {
      max += v.score || 0;
      earned += v.earned || 0;
      if (v.isCorrect === null || v.isCorrect === undefined) hasNull = true;
      else if (v.isCorrect === false) {
        if (v.partial) partial = true;
        else hardError = true;
      }
    });
    let isCorrect;
    if (hasNull) isCorrect = null;
    else if (hardError) isCorrect = false;
    else isCorrect = true; // 全对或仅含半对（partial 标志区分）
    return { isCorrect: isCorrect, partial: !hardError && partial, points: { max: max, earned: earned } };
  }

  Strategies.material = function material(question, userAnswers, opts) {
    const children = Array.isArray(question.children) ? question.children : [];
    const arr = Array.isArray(userAnswers) ? userAnswers : [];
    const childResults = children.map((cq, i) => {
      const v = QB.judgeAnswer(cq, arr[i], opts);
      const points = childPoints(cq, opts);
      v.score = points;
      v.earned = v.isCorrect === true ? points : (v.partial ? Math.round(points / 2) : 0);
      v.index = i;
      return v;
    });
    const agg = aggregateMaterial(childResults);
    return {
      isCorrect: agg.isCorrect,
      partial: agg.partial,
      children: childResults,
      points: agg.points,
      correctAnswer: '',
      userAnswer: '',
      detail: null
    };
  };
  QB.aggregateMaterial = aggregateMaterial;

  /**
   * 统一判分入口
   * @param {Object} question 标准题目模型
   * @param {*} userAnswer 判断题→布尔/字符串；单选→字母；多选→字母数组/串；填空→字符串数组；简答→文本；材料题→各小问作答数组
   * @param {Object} [opts] { pointOf(type) => number } 本场按题型分值解析器（材料题小问按题型计分用）
   */
  QB.judgeAnswer = function judgeAnswer(question, userAnswer, opts) {
    if (!question || !question.type) {
      return { isCorrect: false, partial: false, children: null, points: null, correctAnswer: '', userAnswer: String(userAnswer || ''), detail: null };
    }
    const fn = Strategies[question.type] || Strategies.single;
    const verdict = fn(question, userAnswer, opts);
    return {
      isCorrect: verdict.isCorrect,
      partial: verdict.partial === true,
      children: verdict.children || null,
      points: verdict.points || null,
      correctAnswer: verdict.correctAnswer,
      userAnswer: verdict.userAnswer,
      detail: verdict.detail
    };
  };

  /** 是否需要人工自评（材料题含简答小问时也需要） */
  QB.needsSelfAssessment = function (question) {
    if (!question) return false;
    if (question.type === 'essay') return true;
    if (question.type === 'material') return (question.children || []).some((c) => c.type === 'essay');
    return false;
  };

  QB.JudgeStrategies = Strategies;
})(window);