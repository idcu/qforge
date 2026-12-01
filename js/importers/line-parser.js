(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const BLANK_MARKER = /_{2,}|＿{2,}|（\s*）|\(\s*\)|【\s*】|\[\s*\]/;
  const RE_Q_NUM = /^\s*(\d+)\s*[.、．)）:：]\s*(.*)$/;
  const RE_Q_PAREN = /^\s*[（(]\s*(\d+)\s*[）)]\s*(.*)$/;
  const RE_Q_CN = /^\s*第\s*(\d+)\s*题\s*[.、．:：]?\s*(.*)$/;
  const RE_OPTION = /^\s*([A-Ha-h])\s*[.、．)）:：]\s*(.+)$/;
  // 空格分隔选项（Q-M15b）：`A 选项文本`。仅在「本块已有选项」或「字母是下一个期望字母」时采用，
  // 避免把题干续行里的「A 股…」「B 超…」误当选项。
  const RE_OPTION_SPACE = /^\s*([A-Ha-h])[\s　]+(\S.*)$/;
  const RE_ANSWER = /^\s*(?:答案|参考答案|正确答案)\s*[:：]\s*(.*)$/;
  // 解析类标记（解析/解题思路/考点/释义…）由 QB.Adapters.matchAnalysisMarker 统一识别，
  // 避免与导入表头别名维护两套清单（见 adapters.js ANALYSIS_FIELDS）。
  const RE_CATEGORY = /^\s*(?:分类|类别|章节)\s*[:：]\s*(.*)$/;
  const RE_DIFFICULTY = /^\s*(?:难度|difficulty)\s*[:：]\s*(.*)$/;
  const RE_TAGS = /^\s*(?:标签|知识点|关键词)\s*[:：]\s*(.*)$/;
  /* H-06：题型标记只认两种位置，不再「题干里出现这些字就当题型并删掉」：
   *   ① 带括号的内联标记：[单选题] / （判断题） / 【填空题】——可出现在题干任意位置；
   *   ② 行首标记：可带卷面序号，后面必须跟分隔符（：、. 、）】]）或行尾，如「判断题：…」。
   * 词表按「长词优先」排列，避免「多选题」被「多选」抢先匹配后残留「题」字。 */
  const TYPE_WORDS = '不定项选择题|不定项选择|单项选择题|多项选择题|判断题|单选题|多选题|填空题|简答题|问答题|不定项|单项选择|多项选择|判断|单选|多选|填空|简答';
  const RE_TYPE_BRACKETED = new RegExp('[（(【\\[]\\s*(' + TYPE_WORDS + ')\\s*[）)】\\]]');
  const RE_TYPE_PREFIX = new RegExp('^\\s*(?:\\d+\\s*[.、．)）]\\s*)?(' + TYPE_WORDS + ')\\s*(?:[:：.、．)]|$)');
  // 材料题内联标记必须带括号：题干中「材料/综合」字样极常见（如「购入材料一批」），
  // 裸词误判风险高；权威导出恒为 [材料题]（见 SPEC-material-m2-plan §3.1/§3.4）。
  const RE_TYPE_MATERIAL_INLINE = /[（(【\[]\s*(材料题|综合题|组合题|材料)\s*[）)】\]]/;
  /* 材料题（material，M2）行式标记，仅在材料块上下文内生效 */
  const RE_MATERIAL_PREFIX = /^材料\s*[:：]\s*([\s\S]*)$/;
  // (1) / （1） / (1). / (1)、 / (1)： 等小问起始（行首，仅材料块内识别）
  const RE_CHILD_Q = /^\s*[(（]\s*(\d+)\s*[)）]\s*[.、．)）:：]?\s*(.*)$/;
  // 容错写法：1-1 / 1–1（解析支持，导出统一不用）
  const RE_CHILD_Q_DASHED = /^\s*(\d+)\s*[-–—]\s*(\d+)\s*[.、．)）:：]?\s*([\s\S]*)$/;
  // 小问分值行（M4）：材料块内、小问上下文中的「分值：25」（归一由 QB.normalizeChildScore）
  const RE_CHILD_SCORE = /^\s*(?:小问分值|分值|分数|score)\s*[:：]\s*(\d+(?:\.\d+)?)\s*分?\s*$/i;
  /** 识别小问起始行，返回 {no, rest} 或 null（仅材料块内调用） */
  function matchChildStart(t) {
    let m = RE_CHILD_Q.exec(t);
    if (m) return { no: parseInt(m[1], 10), rest: m[2] };
    m = RE_CHILD_Q_DASHED.exec(t);
    if (m) return { no: parseInt(m[2], 10), rest: m[3] };
    return null;
  }
  function matchQuestionStart(t) {
    // Q-M15a：行首小数（3.14 / 2.5）不是题号。旧实现把「3.14 是圆周率」切成题 3 + 题干「14 …」，
    // 一道题被拆成两道。判据：分隔符后**无空白**且紧跟数字 → 按小数处理，不算题号。
    if (/^\s*\d+\s*[.．]\s*\d/.test(t)) return null;
    const m = t.match(RE_Q_NUM) || t.match(RE_Q_PAREN) || t.match(RE_Q_CN);
    return m ? { num: m[1], rest: m[2] || '' } : null;
  }
  /**
   * 选项行识别（Q-M15b）：带标点分隔恒认；空格分隔只在「本块已有选项」或
   * 「字母正好是下一个期望字母」时认（见 RE_OPTION_SPACE 注释）。
   * @param {string} t
   * @param {Array} options 当前块已有选项
   * @returns {RegExpMatchArray|null}
   */
  function matchOptionLine(t, options) {
    let m = t.match(RE_OPTION);
    if (m) return m;
    m = t.match(RE_OPTION_SPACE);
    if (!m) return null;
    const letter = m[1].toUpperCase();
    const expected = String.fromCharCode(65 + (options ? options.length : 0));
    return (options && options.length) || letter === expected ? m : null;
  }
  function extractTypeInline(block) {
    const m = block.stem.match(RE_TYPE_BRACKETED) || block.stem.match(RE_TYPE_PREFIX);
    if (m) {
      block.typeHint = QB.Adapters.normalizeType(m[1], '');
      block.stem = block.stem.replace(m[0], '').replace(/^\s*[.、．)）:：]\s*/, '').trim();
    }
  }
  /** 材料块开块标记：仅识别带括号的 [材料题]/（综合题）等；命中则置 typeHint='material' */
  function extractMaterialInline(block) {
    const m = block.stem.match(RE_TYPE_MATERIAL_INLINE);
    if (!m) return false;
    block.typeHint = 'material';
    block.stem = block.stem.replace(m[0], '').replace(/^\s*[.、．)）:：]\s*/, '').trim();
    return true;
  }
  function guessType(block) {
    if (block.typeHint) return block.typeHint;
    if (block.options.length) {
      const letters = QB.normalizeLetters(block.answer);
      return letters.length > 1 ? 'multi' : 'single';
    }
    if (BLANK_MARKER.test(block.stem)) return 'fill';
    if (QB.parseBoolean(block.answer) !== null) return 'judge';
    return 'essay';
  }
  function blockToRaw(block) {
    const type = guessType(block);
    return {
      type: type,
      question: block.stem,
      options: block.options,
      answer: block.answer,
      analysis: block.analysis,
      category: block.category || '',
      difficulty: block.difficulty || 0,
      tags: block.tags || [],
      reference_answer: type === 'essay' ? block.answer : '',
      // 材料小问分值（M4）：普通题不使用；0 表示未设置
      score: block.score || 0
    };
  }
  /**
   * 文本行 → 题目块
   * 第一道题号之前的内容（文档标题/导出信息/前言）自动忽略。
   */
  function newBlock(stem) {
    return { stem: stem || '', options: [], answer: '', analysis: '', category: '', difficulty: 0, tags: [], score: 0, typeHint: '' };
  }
  /**
   * 行 → 题目块。
   * 普通题：题号开块，元数据/选项/续行归属当前块。
   * 材料题：顶层题号内联 [材料题] 开「材料块」（isMaterial），
   *   材料行（材料：…，可跨行）+ 若干 `(n)` 小问块；下一个顶层题号（2. / 第N题）收尾。
   *   小问 (n) 仅在材料块内识别，普通题的 (1) 编号行为不受影响。
   */
  function parseLines(lines) {
    const blocks = [];
    let cur = null;          // 普通块，或材料块内「当前小问块」
    let started = false;     // 是否已出现首道题（普通模式前言过滤）
    let mb = null;           // 当前材料块（null=普通模式）
    let collectingMaterial = false;
    let parentAnalysisOpen = false; // 父题解析已开始：小问前的续行归父题解析（多行合并文本）
    let lastChildNo = 0;
    // Q-M15c：上一行「答案之后被并入解析」的纯文本行。若紧跟着出现「A. …」这种新题块选项，
    // 说明它是下一道（无题号）题的题干，需要从解析里退回。
    let plainLine = null;
    const pushNormal = () => {
      if (cur && (cur.stem || cur.options.length)) blocks.push(cur);
      cur = null;
    };
    const closeMaterial = () => {
      if (!mb) return;
      if (cur) { mb.children.push(cur); cur = null; }
      blocks.push(mb);
      mb = null;
      collectingMaterial = false;
      parentAnalysisOpen = false;
      lastChildNo = 0;
    };
    const openChild = (no, rest) => {
      if (cur) mb.children.push(cur);
      collectingMaterial = false;
      parentAnalysisOpen = false;
      if (no !== lastChildNo + 1) {
        mb.warnings.push('小问序号不连续：期望 (' + (lastChildNo + 1) + ')，实际 (' + no + ')');
      }
      lastChildNo = no;
      cur = newBlock(rest.trim());
      extractTypeInline(cur);
    };
    lines.forEach((raw) => {
      const t = String(raw || '').trim();
      if (!t) return;
      /* ---- 材料块上下文 ---- */
      if (mb) {
        // 1) 小问起始（优先于 RE_Q_PAREN，否则 (n) 会被当成普通新题）
        const child = matchChildStart(t);
        if (child) { openChild(child.no, child.rest); return; }
        // 2) 下一个顶层题号（2. / 2、 / 第N题；裸 (n) 不算）→ 材料块收尾后走普通开块
        const topM = t.match(RE_Q_NUM) || t.match(RE_Q_CN);
        if (topM) {
          closeMaterial();
          started = true;
          cur = newBlock((topM[2] || '').trim());
          extractTypeInline(cur);
          extractMaterialInline(cur);
          // 若新顶层题又是材料题，则立即转入材料块
          if (cur.typeHint === 'material') {
            const stem = cur.stem;
            mb = { isMaterial: true, stem: stem, material: '', children: [],
              analysis: cur.analysis || '', category: cur.category || '',
              difficulty: cur.difficulty || 0, tags: cur.tags || [], warnings: [] };
            cur = null; collectingMaterial = false; parentAnalysisOpen = false; lastChildNo = 0;
          }
          return;
        }
        // 3) 材料标记行
        const mm = t.match(RE_MATERIAL_PREFIX);
        if (mm) { collectingMaterial = true; parentAnalysisOpen = false; if (mm[1].trim()) mb.material += (mb.material ? '\n' : '') + mm[1].trim(); return; }
        // 4) 已进入小问：分值/答案/解析/分类/选项等归属当前小问
        if (cur) {
          const sm = t.match(RE_CHILD_SCORE);
          if (sm) { cur.score = QB.normalizeChildScore(sm[1]); return; }
          let m = t.match(RE_ANSWER);
          if (m) { cur.answer = m[1].trim(); return; }
          const am = QB.Adapters.matchAnalysisMarker(t);
          if (am) { cur.analysis = QB.Adapters.appendAnalysis(cur.analysis, am.label, am.text); return; }
          m = matchOptionLine(t, cur.options);
          if (m && cur.options.length < 26) { cur.options.push({ letter: m[1].toUpperCase(), text: m[2].trim() }); return; }
          // 材料块内小问不单独设分类/难度/标签（继承父题）；这些行出现在此忽略
          if (RE_CATEGORY.test(t) || RE_DIFFICULTY.test(t) || RE_TAGS.test(t)) return;
          if (cur.answer) cur.analysis = cur.analysis ? cur.analysis + '\n' + t : t;
          else cur.stem = cur.stem ? cur.stem + ' ' + t : t;
          return;
        }
        // 5) 还没有小问：父题元数据（分类/难度/标签/解析）在小问出现前可识别；
        //    小问开始后这些行被忽略（子问继承父题）
        let pm = t.match(RE_CATEGORY);
        if (pm) { parentAnalysisOpen = false; mb.category = pm[1].trim(); return; }
        pm = t.match(RE_DIFFICULTY);
        if (pm) { parentAnalysisOpen = false; mb.difficulty = QB.Adapters.normalizeDifficulty(pm[1].trim()); return; }
        pm = t.match(RE_TAGS);
        if (pm) { parentAnalysisOpen = false; mb.tags = QB.Adapters.normalizeTags(pm[1].trim()); return; }
        const am = QB.Adapters.matchAnalysisMarker(t);
        if (am) { mb.analysis = QB.Adapters.appendAnalysis(mb.analysis, am.label, am.text); parentAnalysisOpen = true; return; }
        // 父题解析已开始且尚未进入小问：多行合并解析的续行归父题（如「【释义】…」分段）
        if (parentAnalysisOpen) {
          mb.analysis = mb.analysis ? mb.analysis + '\n' + t : t;
          return;
        }
        // 其余行归入材料（无「材料：」标记时容错并警告一次）
        if (!collectingMaterial) {
          collectingMaterial = true;
          mb.warnings.push('未发现「材料：」标记行，材料块首行前的文本按材料正文处理');
        }
        mb.material += (mb.material ? '\n' : '') + t;
        return;
      }
      /* ---- 普通模式（与旧逻辑等价） ---- */
      const qs = matchQuestionStart(t);
      if (qs) {
        started = true;
        pushNormal();
        cur = newBlock(qs.rest.trim());
        extractTypeInline(cur);
        extractMaterialInline(cur);
        // 顶层 [材料题] → 转材料块
        if (cur.typeHint === 'material') {
          mb = { isMaterial: true, stem: cur.stem, material: '', children: [],
            analysis: '', category: '', difficulty: 0, tags: [], warnings: [] };
          cur = null;
          collectingMaterial = false;
          parentAnalysisOpen = false;
          lastChildNo = 0;
        }
        return;
      }
      // 首道题号之前的前言（Markdown 标题、导出时间等）不计入题目
      if (!started) return;
      if (!cur) cur = newBlock('');
      let m = t.match(RE_ANSWER);
      if (m) { cur.answer = m[1].trim(); plainLine = null; return; }
      const am = QB.Adapters.matchAnalysisMarker(t);
      if (am) { cur.analysis = QB.Adapters.appendAnalysis(cur.analysis, am.label, am.text); plainLine = null; return; }
      m = t.match(RE_CATEGORY);
      if (m) { cur.category = m[1].trim(); plainLine = null; return; }
      m = t.match(RE_DIFFICULTY);
      if (m) { cur.difficulty = QB.Adapters.normalizeDifficulty(m[1].trim()); plainLine = null; return; }
      m = t.match(RE_TAGS);
      if (m) { cur.tags = QB.Adapters.normalizeTags(m[1].trim()); plainLine = null; return; }
      m = matchOptionLine(t, cur.options);
      if (m) {
        const letter = m[1].toUpperCase();
        // Q-M15c：本块已有答案与选项，又出现「A. …」→ 这是下一道（无题号）题的选项。
        // 旧实现会把它当成上一题的重复 A 选项，且上一题的解析被下一题题干污染。
        if (cur.answer && plainLine !== null && letter === 'A') {
          const stem = plainLine || '';
          if (stem) {
            // 从解析尾部退回这一行（marker 追加的多行不受影响：plainLine 只记纯续行）
            cur.analysis = cur.analysis === stem ? ''
              : cur.analysis.slice(0, cur.analysis.length - stem.length - 1);
          }
          pushNormal();
          cur = newBlock(stem);
          extractTypeInline(cur);
          cur.options.push({ letter: letter, text: m[2].trim() });
          plainLine = null;
          return;
        }
        if (cur.options.length < 26) {
          cur.options.push({ letter: letter, text: m[2].trim() });
          plainLine = null;
          return;
        }
      }
      // 续行
      if (cur.answer) {
        cur.analysis = cur.analysis ? cur.analysis + '\n' + t : t;
        plainLine = t;
      } else {
        cur.stem = cur.stem ? cur.stem + ' ' + t : t;
        plainLine = null;
      }
    });
    if (mb) closeMaterial();
    pushNormal();
    return blocks;
  }
  /** 题目块 → 标准题目（复用 Adapters.toStandard，聚合逐题警告） */
  function blocksToQuestions(blocks) {
    const questions = [];
    const warnings = [];
    blocks.forEach((b, i) => {
      if (b.isMaterial) {
        // 材料块：children 复用 blockToRaw 映射，交 Adapters.toStandard 递归校验
        const res = QB.Adapters.toStandard({
          type: 'material',
          material: b.material,
          question: b.stem,
          analysis: b.analysis,
          category: b.category,
          difficulty: b.difficulty,
          tags: b.tags,
          children: b.children.map(blockToRaw)
        });
        b.warnings.forEach((w) => warnings.push('第 ' + (i + 1) + ' 题（材料）：' + w));
        res.warnings.forEach((w) => warnings.push('第 ' + (i + 1) + ' 题：' + w));
        questions.push(res.question);
        return;
      }
      const res = QB.Adapters.toStandard(blockToRaw(b));
      res.warnings.forEach((w) => warnings.push('第 ' + (i + 1) + ' 题：' + w));
      questions.push(res.question);
    });
    return { questions, warnings };
  }
  QB.LineParser = {
    parseLines: parseLines,
    blocksToQuestions: blocksToQuestions,
    matchQuestionStart: matchQuestionStart,
    matchChildStart: matchChildStart,
    blockToRaw: blockToRaw,
    RE_MATERIAL_PREFIX: RE_MATERIAL_PREFIX,
    RE_CHILD_Q: RE_CHILD_Q,
    RE_CHILD_Q_DASHED: RE_CHILD_Q_DASHED,
    RE_TYPE_MATERIAL_INLINE: RE_TYPE_MATERIAL_INLINE
  };
})(window);