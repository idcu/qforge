/**
 * UI 渲染器弹窗构建单元测试（Node）
 * 覆盖组卷 / 练习·考试开始弹窗的纯 HTML 构建：属性可被 querySelector 命中（回归：
 * 曾因 `data-bp-min"` 多写一个引号导致属性名错位、点「开始」抛 TypeError）、题型复选框数量、
 * 分类转义、题量默认值。
 * 说明：ui-renderer 在共享 harness 中默认跳过（纯 DOM 渲染器），本用例按 index.html 的方式
 * 手动加载 ui-renderer.js，不修改共享 harness，避免影响其它套件。
 * 运行：node scripts/ui-renderer.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');
const { QB, window } = await createHarness(QB_DIR);

// 手动加载纯 HTML 渲染器（与 _harness 的加载方式一致：以 window 作为 global 执行 IIFE）
// 方向 C 拆分后按 index.html 的顺序：先子文件挂载命名空间，再由 ui-renderer.js 合并装配。
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-dialogs.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-view-base.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-views-home.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-views-quiz.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-views-lists.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-views-result.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer-core.js'), 'utf8'))(window, window);
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/ui-renderer.js'), 'utf8'))(window, window);
// DOM 增量更新的纯对账逻辑（plan 不触碰 DOM，可直接在 Node 跑）
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/dom-patch.js'), 'utf8'))(window, window);

const UI = window.QB.UIRenderer;
const DP = window.QB.DomPatch;
const NTYPES = QB.CONFIG.TYPES.length;

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
function deepEq(a, b, l) { eq(JSON.stringify(a), JSON.stringify(b), l); }
const avail = {};
QB.CONFIG.TYPES.forEach((t, i) => { avail[t] = i + 1; });
const cats = ['分类A', '分类B', '含<b>标签'];

section('组卷弹窗：属性可查询（回归 data-bp-min/max 多引号）');
{
  const html = UI.renderMixDialog(avail, cats);
  ok(html.indexOf('<select data-bp-min aria-label="难度下限">') >= 0, '难度下限属性为 data-bp-min（无多余引号，且有可访问名称）');
  ok(html.indexOf('<select data-bp-max aria-label="难度上限">') >= 0, '难度上限属性为 data-bp-max（无多余引号，且有可访问名称）');
  ok(html.indexOf('data-bp-min"') < 0, '无 `data-bp-min"` 畸形属性');
  ok(html.indexOf('data-bp-max"') < 0, '无 `data-bp-max"` 畸形属性');
  ok(html.indexOf('<select data-bp-cat aria-label="组卷分类">') >= 0, '分类下拉为 data-bp-cat 且有可访问名称');
  const n = (html.match(/data-bp-type=/g) || []).length;
  eq(n, NTYPES, '每题型一行（data-bp-type 个数 = 题型数）');
  ok(html.indexOf('data-bp-pts') < 0, '组卷弹窗不含每题分值列（保持现状）');
  ok(html.indexOf('id="bp-exam"') >= 0, '含考试模式开关');
  ok(html.indexOf('id="bp-shuffle-child"') >= 0, '组卷含材料题小问乱序开关（M4）');
  ok(html.indexOf('data-action="modal-ok">开始') >= 0, '含「开始」按钮');
}

section('练习/考试开始弹窗：每题型数量+分值、考试时长、练习计时开关');
{
  const p = UI.renderStartDialog('practice', avail, cats, {});
  ok(p.indexOf('练习模式') >= 0, '练习模式标题');
  ok(p.indexOf('考试模式') < 0, '练习弹窗不含考试标题');
  const nc = (p.match(/data-bp-type=/g) || []).length;
  eq(nc, NTYPES, '每题型一个数量输入（data-bp-type 个数 = 题型数）');
  const np = (p.match(/data-bp-pts=/g) || []).length;
  eq(np, NTYPES, '每题型一个分值输入（data-bp-pts 个数 = 题型数）');
  ok(p.indexOf('class="bp-pts"') >= 0, '分值列使用 .bp-pts');
  ok(p.indexOf('placeholder="默认"') >= 0, '每题分值留空=默认（M4 显式覆盖语义）');
  ok(p.indexOf('id="st-shuffle-child"') >= 0, '练习弹窗含材料题小问乱序开关（M4）');
  ok(p.indexOf('<select data-st-cat aria-label="练习/考试分类">') >= 0, '分类下拉为 data-st-cat 且有可访问名称');
  ok(p.indexOf('id="st-duration"') < 0, '练习弹窗不含考试时长');
  ok(p.indexOf('id="st-timer"') >= 0, '练习弹窗含「显示计时」开关');
  ok(p.indexOf('data-action="modal-cancel">取消') >= 0, '含取消按钮');
  ok(p.indexOf('data-action="modal-ok">开始') >= 0, '含开始按钮');

  const e = UI.renderStartDialog('exam', avail, cats, {});
  ok(e.indexOf('考试模式') >= 0, '考试模式标题');
  ok(e.indexOf('id="st-duration"') >= 0, '考试弹窗含考试时长输入');
  ok(e.indexOf('value="30"') >= 0, '考试时长默认 30 分钟');
  ok(e.indexOf('id="st-shuffle-child"') >= 0, '考试弹窗也含材料题小问乱序开关');
  ok(e.indexOf('id="st-timer"') < 0, '考试弹窗不含练习计时开关');
  ok(e.indexOf('data-bp-pts=') >= 0, '考试弹窗也含每题分值列');
}

section('开始弹窗回填上次参数（StartPrefs）');
{
  const prefs = {
    counts: { single: 5, judge: 2 },
    points: { single: 15 },
    category: '分类B',
    durationMin: 45,
    showTimer: true,
    shuffleOptions: false,
    shuffleChildren: true
  };
  const p = UI.renderStartDialog('practice', avail, cats, { prefs: prefs });
  ok(/data-bp-type="single"[^>]*value="5"/.test(p), '回填单选题数量 5');
  ok(/data-bp-type="judge"[^>]*value="2"/.test(p), '回填判断题数量 2');
  ok(/data-bp-pts="single"[^>]*value="15"/.test(p), '回填单选每题分值 15');
  ok(p.indexOf('<option value="分类B" selected>') >= 0, '回填分类选中');
  ok(/id="st-timer" checked/.test(p), '回填练习计时开');
  ok(/id="st-shuffle-child" checked/.test(p), '回填小问乱序开');
  ok(!/id="st-shuffle-opt" checked/.test(p), '回填选项乱序关');

  const e = UI.renderStartDialog('exam', avail, cats, { prefs: prefs });
  ok(/id="st-duration"[^>]*value="45"/.test(e), '考试时长回填 45 分钟');
  ok(e.indexOf('id="st-timer"') < 0, '考试弹窗仍不含练习计时');
}

section('可用数量显示与分类转义');
{
  const html = UI.renderStartDialog('practice', avail, cats, {});
  ok(html.indexOf('（可选 1）') >= 0, '显示题型可用数量');
  ok(html.indexOf('含&lt;b&gt;标签') >= 0, '分类名经 HTML 转义');
  ok(html.indexOf('含<b>标签') < 0, '原始未转义分类名不出现');
}

section('答题界面：题干渲染（回归：非材料题曾看不到题干，只看到选项）');
{
  const mkEngine = (q) => ({
    mode: 'practice',
    questions: [q], currentIndex: 0, results: [null], answers: [undefined],
    getCurrentQuestion: () => q,
    getProgress: () => ({ current: 1, total: 1, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => false,
    canSubmit: () => false,
    isLastQuestion: () => true
  });
  const single = { type: 'single', question: '单选题干唯一标识XYZ', options: ['甲', '乙', '丙', '丁'], answer: 'A' };
  const h1 = UI.renderQuiz(mkEngine(single), {});
  ok(h1.indexOf('class="question-text"') >= 0, '单选：渲染题干容器 question-text');
  ok(h1.indexOf('单选题干唯一标识XYZ') >= 0, '单选：题干文本可见');
  const judge = { type: 'judge', question: '判断题干ABC', options: ['正确', '错误'], answer: 'A' };
  ok(UI.renderQuiz(mkEngine(judge), {}).indexOf('判断题干ABC') >= 0, '判断题：题干文本可见');
  const fill = { type: 'fill', question: '填空题干DEF', blanks: ['x', 'y'], answer: 'x' };
  ok(UI.renderQuiz(mkEngine(fill), {}).indexOf('填空题干DEF') >= 0, '填空题：题干文本可见');
  const essay = { type: 'essay', question: '简答题干GHI', reference_answer: '参考' };
  ok(UI.renderQuiz(mkEngine(essay), {}).indexOf('简答题干GHI') >= 0, '简答题：题干文本可见');
  const mat = {
    type: 'material', question: '材料总题干JKL', material: '共享材料MNO',
    children: [{ type: 'single', question: '小问题干PQR', options: ['A1', 'A2'], answer: 'A' }]
  };
  const h3 = UI.renderQuiz(mkEngine(mat), {});
  ok(h3.indexOf('共享材料MNO') >= 0, '材料题：共享材料可见');
  ok(h3.indexOf('小问题干PQR') >= 0, '材料题：小问题干可见');

  // Q-M20：选项组可访问性（radiogroup + roving tabindex）
  ok(h1.indexOf('role="radiogroup"') >= 0, '选项列表有 radiogroup 容器');
  eq((h1.match(/data-option="1"/g) || []).length, 4, '四个选项都带 data-option');
  eq((h1.match(/role="radio"/g) || []).length, 4, '单选：选项 role=radio');
  eq((h1.match(/tabindex="0"/g) || []).length, 1, 'roving：组内只有 1 个 tabindex=0');
  eq((h1.match(/tabindex="-1"/g) || []).length, 3, 'roving：其余选项 tabindex=-1');
  const hMulti = UI.renderQuiz(mkEngine({ type: 'multi', question: '多选', options: ['甲', '乙'], answer: 'A' }), {});
  ok(hMulti.indexOf('aria-multiselectable="true"') >= 0, '多选：radiogroup 标注 aria-multiselectable');
  eq((hMulti.match(/role="checkbox"/g) || []).length, 2, '多选：选项 role=checkbox');
  eq((UI.renderQuiz(mkEngine(judge), {}).match(/tabindex="0"/g) || []).length, 1, '判断题：roving 唯一可聚焦');
}

section('答题卡：状态类与图例（正确/错误/已答/未答/待自评）');
{
  const qs = [{ type: 'single', question: 'a', options: ['1', '2'], answer: 'A' },
    { type: 'judge', question: 'b', answer: 'A' },
    { type: 'essay', question: 'c', reference_answer: 'x' },
    { type: 'single', question: 'd', options: ['1', '2'], answer: 'A' },
    { type: 'single', question: 'e', options: ['1', '2'], answer: 'A' }];
  const statuses = ['correct', 'partial', 'pending', 'empty', 'wrong'];
  const engine = {
    mode: 'practice', questions: qs, currentIndex: 1, results: [null, null, null, null], answers: [undefined, undefined, undefined, undefined],
    getCurrentQuestion: () => qs[1],
    getProgress: () => ({ current: 2, total: 4, percentage: 25 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => false, canSubmit: () => false, isLastQuestion: () => false,
    statusAt: (i) => statuses[i],
    answeredCount: () => 3
  };
  const html = UI.renderQuiz(engine, {});
  ok(html.indexOf('ac-cell ac-correct') >= 0, '答题卡含「正确」状态格（ac-correct）');
  ok(html.indexOf('ac-cell ac-partial') >= 0, '答题卡含「半对」状态格（ac-partial）');
  ok(html.indexOf('ac-cell ac-wrong') >= 0, '答题卡含「错误」状态格（ac-wrong）');
  ok(html.indexOf('ac-cell ac-pending') >= 0, '答题卡含「待自评」状态格（ac-pending）');
  ok(html.indexOf('ac-cell ac-empty') >= 0, '答题卡含「未答」状态格（ac-empty）');
  ok(html.indexOf('ac-cell ac-partial cur') >= 0, '当前题高亮 cur 与半对状态叠加（ac-partial cur）');
  ok(html.indexOf('ac-dot ac-correct') >= 0 && html.indexOf('ac-dot ac-wrong') >= 0, '图例含正确/错误色点');
  ok(html.indexOf('ac-dot ac-partial') >= 0, '图例含半对色点');
  ok(html.indexOf('ac-dot ac-pending') >= 0, '图例含待自评色点');
}

section('收藏按钮：已收藏态（实心星 + fav-on 高亮）');
{
  const q = { type: 'single', question: 'x', options: ['1', '2'], answer: 'A' };
  const engine = {
    mode: 'practice', questions: [q], currentIndex: 0, results: [null], answers: [undefined],
    getCurrentQuestion: () => q,
    getProgress: () => ({ current: 1, total: 1, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => false, canSubmit: () => false, isLastQuestion: () => true
  };
  const off = UI.renderQuiz(engine, {});
  ok(off.indexOf('☆ 收藏') >= 0, '未收藏：空心星「☆ 收藏」');
  ok(off.indexOf('fav-on') < 0, '未收藏：无 fav-on 类');
  const on = UI.renderQuiz(engine, { favorited: true });
  ok(on.indexOf('★ 已收藏') >= 0, '已收藏：实心星「★ 已收藏」');
  ok(on.indexOf('fav-on') >= 0, '已收藏：按钮带 fav-on 高亮类');
}

section('搜索视图：筛选/计数/练习入口同一行且 sticky');
{
  const results = [{ type: 'single', question: '搜索命中题', options: ['1', '2'], answer: 'A' }];
  const criteria = { keyword: '搜索', type: '', category: '', tag: '', categories: ['分类A'], tags: [] };
  const html = UI.renderSearch({ name: 'B' }, 100, results, criteria, 0);
  ok(html.indexOf('toolbar stick-head search-bar') >= 0, '搜索工具栏为 sticky 单行容器');
  ok(html.indexOf('data-action="search-input"') >= 0, '含关键词输入');
  ok(html.indexOf('search-count') >= 0 && html.indexOf('共 1 / 100 题') >= 0, '计数与筛选同容器');
  ok(html.indexOf('data-action="search-practice"') >= 0, '练习入口同容器');
  ok(html.indexOf('用搜索结果练习（1 题') >= 0, '练习按钮文案含题数');
  // 计数与练习按钮必须出现在同一个 toolbar 容器内（不跨容器）
  const bar = html.slice(html.indexOf('toolbar stick-head search-bar'), html.indexOf('</div>', html.indexOf('practice')));
  ok(bar.indexOf('search-count') >= 0 && bar.indexOf('search-practice') >= 0, '计数与练习入口处于同一行容器');
}

section('历史统计：sticky 卡片');
{
  const stats = { total: 3, avgScore: 80, avgAccuracy: 75, bestScore: 100 };
  const recs = [{ id: '1', mode: 'practice', bankName: 'B', createdAt: Date.now(), score: 10, correct: 1, wrong: 0, accuracy: 100 }];
  const html = UI.renderHistoryList(recs, stats);
  ok(html.indexOf('card stick-head') >= 0, '历史统计卡片带 stick-head（固定在菜单栏下方）');
  ok(html.indexOf('历史统计') >= 0, '历史统计标题存在');
}

section('开始弹窗：自定义标题（错题重练等场景）');
{
  const html = UI.renderStartDialog('practice', avail, cats, { title: '错题重练（7 题）' });
  ok(html.indexOf('错题重练（7 题）') >= 0, '弹窗标题使用自定义文案');
  ok(html.indexOf('id="st-timer"') >= 0, '错题重练（练习）仍含计时开关');
}

section('区域数组：键序稳定、拼接等于整块字符串、顶层带 data-region（阶段 A·DOM 增量更新）');
{
  const mkQ = (mode, qs, idx, answered) => ({
    mode: mode, questions: qs, currentIndex: idx,
    results: qs.map(() => (answered ? { isCorrect: true, correctAnswer: 'A', userAnswer: 'A' } : null)),
    answers: qs.map(() => 'A'),
    getCurrentQuestion: () => qs[idx],
    getProgress: () => ({ current: idx + 1, total: qs.length, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => answered, canSubmit: () => true,
    isLastQuestion: () => idx === qs.length - 1,
    statusAt: () => 'empty', answeredCount: () => 0
  });
  const s1 = { type: 'single', question: '题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' };
  const s2 = { type: 'judge', question: '题二', answer: 'A' };

  // 考试倒计时：答题头内 #quiz-timer（每秒就地更新，不整块重建）
  const tq = UI.renderQuizRegions(mkQ('practice', [s1], 0, false), { timerText: '01:59' });
  const tqHtml = tq.map((r) => r.html).join('');
  ok(tqHtml.indexOf('id="quiz-timer"') >= 0 && tqHtml.indexOf('⏱ 01:59') >= 0, '答题头显示倒计时（#quiz-timer）');
  ok(UI.renderQuizRegions(mkQ('practice', [s1], 0, false), {}).map((r) => r.html).join('').indexOf('⏱') < 0, '无 timerText 不渲染倒计时');

  const qr = UI.renderQuizRegions(mkQ('practice', [s1], 0, false), {});
  eq(qr.map((r) => r.key).join(','), 'quiz-head,quiz-progress,quiz-question,quiz-actions', '单选单题：区域键序');
  eq(qr.map((r) => r.html).join(''), UI.renderQuiz(mkQ('practice', [s1], 0, false), {}), '区域拼接 = renderQuiz 整块字符串');
  ok(qr[2].html.indexOf('data-region="quiz-question"') >= 0, '题面区域顶层带 data-region');
  ok(qr[0].html.indexOf('data-region="quiz-head"') >= 0, '头部区域顶层带 data-region');

  const qr2 = UI.renderQuizRegions(mkQ('practice', [s1, s2], 1, true), {});
  ok(qr2.map((r) => r.key).indexOf('quiz-card') >= 0, '多题：含 quiz-card 区域');
  ok(qr2.map((r) => r.key).indexOf('quiz-feedback') >= 0, '已答：含 quiz-feedback 区域');
  eq(qr2.map((r) => r.html).join(''), UI.renderQuiz(mkQ('practice', [s1, s2], 1, true), {}), '多题区域拼接一致');
  ok(UI.renderQuizRegions(mkQ('practice', [], 0, false), {}) === null, '无当前题：区域返回 null（调用方回退整块）');
}

section('DOM 增量对账：作答区/列表仅重建变化区域（QB.DomPatch.plan）');
{
  const mkQ = (mode, qs, idx, answered) => ({
    mode: mode, questions: qs, currentIndex: idx,
    results: qs.map(() => (answered ? { isCorrect: true, correctAnswer: 'A', userAnswer: 'A' } : null)),
    answers: qs.map(() => 'A'),
    getCurrentQuestion: () => qs[idx],
    getProgress: () => ({ current: idx + 1, total: qs.length, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => answered, canSubmit: () => true,
    isLastQuestion: () => idx === qs.length - 1,
    statusAt: () => 'empty', answeredCount: () => 0
  });
  const s1 = { type: 'single', question: '题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' };
  const s2 = { type: 'judge', question: '题二', answer: 'A' };

  // 作答一次：头部/进度条/答题卡「帧」不重建，题面/按钮重建
  const before = DP.snapshot(UI.renderQuizRegions(mkQ('practice', [s1, s2], 0, false), {}));
  const plan1 = DP.plan(before, UI.renderQuizRegions(mkQ('practice', [s1, s2], 0, true), {}));
  ok(plan1.unchanged.indexOf('quiz-head') >= 0, '作答后：头部「不重建」');
  ok(plan1.unchanged.indexOf('quiz-progress') >= 0, '作答后：进度条「不重建」');
  ok(plan1.unchanged.indexOf('quiz-card') >= 0, '作答后：答题卡「帧未变」→ 整张 <details> 不重建');
  ok(plan1.changed.indexOf('quiz-question') >= 0, '作答后：题面需重建（选项态变化）');
  ok(plan1.changed.indexOf('quiz-actions') >= 0, '作答后：按钮区需重建（提交→下一题）');
  eq(plan1.removed.length, 0, '作答后：无区域被移除');

  // 错题本移除一条：工具栏保持，仅该条消失 + 分页条重建
  const items = [
    { questionKey: 'k1', question: { type: 'single', question: 'q1', options: ['1', '2'], answer: 'A' }, wrongCount: 2 },
    { questionKey: 'k2', question: { type: 'judge', question: 'q2', answer: 'A' }, wrongCount: 1 }
  ];
  const wr = UI.renderWrongListRegions(items, 0);
  eq(wr.map((r) => r.key).join(','), 'wrong-toolbar,wrong-item-k1,wrong-item-k2,wrong-pager', '错题本：区域键序（逐条 keyed）');
  eq(wr.map((r) => r.html).join(''), UI.renderWrongList(items, 0), '错题本：区域拼接 = 整块字符串');
  const prvW = {};
  wr.forEach((r) => { prvW[r.key] = r.html; });
  const planW = DP.plan(prvW, UI.renderWrongListRegions(items.slice(1), 0));
  eq(planW.unchanged.join(','), 'wrong-toolbar,wrong-item-k2', '错题本：工具栏与未涉及条目均「不重建」');
  deepEq(planW.removed, ['wrong-item-k1'], '错题本：被移除条目区域随之移除');
  ok(planW.changed.indexOf('wrong-pager') >= 0, '错题本：分页条需重建（计数变化）');

  // 搜索：工具栏为稳定区域；翻页时工具栏不重建（焦点/滚动自然保留）
  const sr = UI.renderSearchRegions({ name: 'B' }, 2, [s1], { keyword: 'x', categories: ['c'], tags: [] }, 0);
  eq(sr[0].key, 'search-bar', '搜索：首个区域为工具栏');
  ok(sr[0].html.indexOf('data-region="search-bar"') >= 0, '搜索：工具栏顶层带 data-region');
  eq(sr.map((r) => r.html).join(''), UI.renderSearch({ name: 'B' }, 2, [s1], { keyword: 'x', categories: ['c'], tags: [] }, 0), '搜索：区域拼接 = 整块字符串');
}

section('收藏夹：富文本记号不原样泄漏（回归：曾用 escapeHtml 而非 toPlain）');
{
  const q = {
    type: 'single', question: '函数 x^{2} 与图片 ![示意图](asset:as12345678-9)',
    options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A'
  };
  const html = UI.renderFavoritesList([{ questionKey: 'k-rich', question: q, addedAt: 0 }], 0);
  ok(html.indexOf('函数 x2 与图片') >= 0, '上标记号去标记后以纯文本 x2 呈现（列表紧凑态）');
  ok(html.indexOf('x^{2}') < 0, '不出现原始记号 x^{2}');
  ok(html.indexOf('[示意图]') >= 0, '图片占位转为纯文本 [示意图]');
  ok(html.indexOf('asset:') < 0, '不泄漏 asset: 内部标记');
}

section('结果页：未作答与待自评分开计数（回归）');
{
  const qs = [{ type: 'single', question: 'a', options: ['1', '2'], answer: 'A' }, { type: 'essay', question: 'b', reference_answer: 'x' }];
  const mk = (score) => ({
    questions: qs,
    results: [null, { isCorrect: null, correctAnswer: 'x', userAnswer: 'y' }],
    getScore: () => score,
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  });
  const html = UI.renderResult(mk({ score: 0, correct: 0, wrong: 0, partial: 0, pending: 2, unanswered: 1, pendingSelfAssess: 1, accuracy: 0 }), { name: 'B' }, {});
  ok(html.indexOf('<div class="st-num">1</div><div class="st-label">未作答</div>') >= 0, '统计卡含「未作答 1」');
  ok(html.indexOf('<div class="st-num">1</div><div class="st-label">待自评</div>') >= 0, '统计卡含「待自评 1」');
  ok(html.indexOf('1 道题未作答') >= 0, '提示文案单列未作答');
  ok(html.indexOf('1 道简答题') >= 0, '提示文案单列待自评');
  ok(html.indexOf('2 道简答题') < 0, '不再把未作答混算成待自评');

  const allSelf = UI.renderResult(mk({ score: 0, correct: 0, wrong: 0, partial: 0, pending: 1, unanswered: 0, pendingSelfAssess: 1, accuracy: 0 }), { name: 'B' }, {});
  ok(allSelf.indexOf('未作答</div>') < 0, '无未作答时不渲染未作答卡');
  ok(allSelf.indexOf('1 道简答题') >= 0, '仅待自评时文案正确');
  ok(allSelf.indexOf('data-action="result-self-correct" data-qidx="1"') >= 0, '待自评简答含结果页自评按钮（按题号定位）');
  ok(allSelf.indexOf('data-action="result-self-wrong" data-qidx="1"') >= 0, '结果页自评含「我答错了」');
  ok(allSelf.indexOf('逐题/逐小问点') >= 0, '文案指引结果页内联自评');

  // 材料题：仅待自评的简答小问渲染按钮，已判定小问不渲染
  const mq = {
    type: 'material', material: '共享材料', question: '材料题',
    children: [{ type: 'single', question: '小问1', options: ['甲', '乙'], answer: 'A' }, { type: 'essay', question: '小问2', reference_answer: '参考' }]
  };
  const mresult = {
    isCorrect: null, points: { max: 20, earned: 10 },
    children: [
      { isCorrect: true, correctAnswer: '甲', userAnswer: '甲', score: 10, earned: 10 },
      { isCorrect: null, correctAnswer: '参考', userAnswer: '作答', score: 10, earned: 0 }
    ]
  };
  const mhtml = UI.renderResult({
    questions: [mq],
    results: [mresult],
    getScore: () => ({ score: 10, correct: 0, wrong: 0, partial: 0, pending: 1, unanswered: 0, pendingSelfAssess: 1, accuracy: 0 }),
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  }, { name: 'B' }, {});
  ok(mhtml.indexOf('data-action="result-self-correct" data-qidx="0" data-child="1"') >= 0, '材料待自评小问按钮带 data-child');
  ok(mhtml.indexOf('data-child="0"') < 0, '已判定小问不渲染自评按钮');
  ok(mhtml.indexOf('得分 10/10') >= 0, '材料小问显示得分/满分');
}

section('P0-06：结果页 meta.title 必须转义（H-09）');
{
  const evilTitle = '<img src=x onerror="alert(1)"><b>粗</b>';
  const html = UI.renderResult({
    questions: [],
    results: [],
    getScore: () => ({ score: 0, correct: 0, wrong: 0, partial: 0, pending: 0, unanswered: 0, pendingSelfAssess: 0, accuracy: 0 }),
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  }, { name: 'B' }, { title: evilTitle });
  ok(html.indexOf('<img src=x') < 0, '原始 <img 标签未进入结果页 HTML');
  ok(html.indexOf('onerror="alert(1)"') < 0, '事件属性未被注入');
  ok(html.indexOf('&lt;img src=x') >= 0, '标题以转义形式呈现（&lt;img src=x）');
  ok(html.indexOf('<b>粗</b>') < 0, '标题里的 <b> 同样被转义');
}

section('L-02：紧凑列表截断先于转义（实体不被切坏）');
{
  const VB = window.QB.UIRendererViewBase;
  const raw = 'x'.repeat(59) + '&y';
  eq(typeof VB.plainCut, 'function', 'plainCut 由 view-base 导出（同层结果域取用）');
  eq(VB.plainCut('A&B', 2), 'A&amp;', '按原文字数截断：& 输出完整实体');
  eq(VB.plainCut(raw, 60), 'x'.repeat(59) + '&amp;', '第 60 字恰好是 & 时不留半个实体');
  ok(!/&amp(?![;\s<])/.test(VB.plainCut(raw, 60)), '截断结果里没有残缺实体（&amp 后必为 ;）');
  eq(VB.plainCut('x^{2}yz', 2), 'x2', '富文本记号不计入截断字数（先 toPlain 再按原文字数截）');

  // 结果页两处截断（小问题干 60 字、共享材料 120 字）实测走 plainCut
  const longChild = { type: 'single', question: raw, options: [{ letter: 'A', text: 'a' }], answer: 'A' };
  const longMaterial = 'y'.repeat(119) + '&z';
  const mq = { type: 'material', material: longMaterial, question: '引导语', children: [longChild] };
  const html = UI.renderResult({
    questions: [mq],
    results: [{ isCorrect: true, correctAnswer: 'A', userAnswer: 'A',
      children: [{ isCorrect: true, correctAnswer: 'A', userAnswer: 'A', score: 10, earned: 10 }] }],
    getScore: () => ({ score: 10, correct: 1, wrong: 0, partial: 0, pending: 0, unanswered: 0, pendingSelfAssess: 0, accuracy: 100 }),
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  }, { name: 'B' }, {});
  ok(html.indexOf('x'.repeat(59) + '&amp;') >= 0, '小问题干 60 字截断后实体完整');
  ok(html.indexOf('y'.repeat(119) + '&amp;') >= 0, '共享材料 120 字截断后实体完整');
}

section('列表：材料题答案预览（错题/收藏/搜索共用）');
{
  const mq = {
    type: 'material', material: '共享材料正文', question: '材料引导语',
    children: [
      { type: 'single', question: '小问1', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
      { type: 'fill', question: '小问2 ____', blanks: [{ answer: '答案2', accept: [], hint: '' }], answer: '答案2' }
    ],
    analysis: '整题解析'
  };
  const html = UI.renderWrongList([{ questionKey: 'k-material', question: mq, wrongCount: 1, lastAt: 0 }], 0);
  ok(html.indexOf('材料：共享材料正文') >= 0, '材料题：列表显示共享材料');
  ok(html.indexOf('（1）单选 小问1') >= 0, '材料题：列表显示小问 1 题干');
  ok(html.indexOf('（2）填空 小问2') >= 0, '材料题：列表显示小问 2 题干');
  ok(html.indexOf('答案：答案2') >= 0, '材料题：列表显示小问答案');
  ok(html.indexOf('解析：整题解析') >= 0, '材料题：列表显示整题解析');
}

section('结果页：材料题全半对按「半对」呈现');
{
  const q = { type: 'indefinite', question: '半对题', options: [{ letter: 'A', text: 'a' }, { letter: 'B', text: 'b' }], answer: 'AB' };
  const r = { isCorrect: true, partial: true, points: { max: 10, earned: 5 }, correctAnswer: 'AB', userAnswer: 'A', children: null };
  const engine = {
    questions: [q], results: [r], mode: 'practice',
    getScore: () => ({ score: 5, correct: 0, wrong: 0, partial: 1, pending: 0, unanswered: 0, pendingSelfAssess: 0, accuracy: 100 }),
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  };
  const html = UI.renderResult(engine, { name: 'B' }, {});
  ok(html.indexOf('<div class="st-label">半对</div>') >= 0, '结果页统计卡含「半对 1」');
  ok(html.indexOf('◐ 半对') >= 0, '逐题回顾标记半对（不再 ✔ 正确）');
}

section('首页存储卡：API 模式不显示 local 配额文案');
{
  window.location = { protocol: 'http:' };
  QB.DB.backend = 'api';
  const homeApi = UI.renderHome({ name: 'B', description: '' }, { total: 1, byType: {} });
  ok(homeApi.indexOf('后端存储') >= 0, 'API 模式：显示「后端存储」');
  ok(homeApi.indexOf('数据保存在本浏览器') < 0, 'API 模式：不出现「数据保存在本浏览器」误导文案');
  QB.DB.backend = 'local';
  const homeLocal = UI.renderHome({ name: 'B', description: '' }, { total: 1, byType: {} });
  ok(homeLocal.indexOf('本地存储') >= 0, 'local 模式：仍显示本地存储卡');
}

section('来源徽章：端口 + 长路径不丢分隔符');
{
  const uri = 'http://127.0.0.1:8796/verify-tmp/real.apkg';
  const bank = { name: 'URL 来源库', source: { kind: 'url', uri: uri, refreshable: true } };
  const html = UI.renderHome(bank, { total: 1, byType: {} });
  const chip = (html.match(/<span class="src-chip"[^>]*>[\s\S]*?<\/span>/) || [''])[0];
  ok(chip.indexOf('127.0.0.1:8796') >= 0, '徽章保留主机与端口');
  ok(chip.indexOf('…/real.apkg') >= 0, '长路径按段截断且保留分隔符（…/real.apkg）');
  ok(chip.indexOf('8796erify') < 0 && chip.indexOf('8796verify') < 0, '主机与路径之间不再缺少分隔符');
  const shortBank = { name: '短路径', source: { kind: 'url', uri: 'http://127.0.0.1:8796/a.apkg' } };
  const shortHtml = UI.renderHome(shortBank, { total: 1, byType: {} });
  ok(shortHtml.indexOf('127.0.0.1:8796/a.apkg') >= 0, '短路径原样展示（不引入省略号）');
}

section('导入预览：内容校验和行（P4）');
{
  eq(UI.renderImportChecksum(null), '', '无校验和 meta 不渲染');
  const okHtml = UI.renderImportChecksum({ checksum: 'abcd1234', checksumOk: true });
  ok(okHtml.indexOf('data-import-checksum="ok"') >= 0, '校验和一致渲染 ok 状态');
  ok(okHtml.indexOf('abcd1234') >= 0 && okHtml.indexOf('一致') >= 0, '展示校验和与「一致」');
  const bad = UI.renderImportChecksum({ checksum: 'deadbeef', checksumOk: false });
  ok(bad.indexOf('data-import-checksum="mismatch"') >= 0, '校验和不一致渲染 mismatch');
  ok(bad.indexOf('可能被修改或传输损坏') >= 0, '不一致给出风险说明');
}

section('复习计划卡 / 难卡标记 / 本题历史（P2）');
{
  const plan = UI.renderReviewPlan({
    bank: { id: 'b' }, settings: { newPerDay: 20, reviewPerDay: 200 },
    counts: { total: 5, newPicked: 2, duePicked: 3, learning: 0 }
  });
  ok(plan.indexOf('今日复习计划') >= 0, '统计页含复习计划卡');
  ok(plan.indexOf('每日新题上限 <b>20</b>') >= 0, '展示新题上限');
  ok(plan.indexOf('当前队列 5 题') >= 0, '展示当前队列构成');
  ok(plan.indexOf('data-action="review-settings"') >= 0, '含复习设置入口');
  eq(UI.renderReviewPlan(null), '', '无计划对象时不渲染卡片');

  const q = { type: 'judge', question: '历史题', answer: '正确' };
  const engine = {
    mode: 'practice', questions: [q], currentIndex: 0,
    results: [{ isCorrect: true, correctAnswer: '正确', userAnswer: '正确', analysis: '' }],
    answers: [true],
    getCurrentQuestion: () => q,
    getProgress: () => ({ current: 1, total: 1, percentage: 100 }),
    getScore: () => ({ score: 10, correct: 1, wrong: 0 }),
    hasAnswered: () => true, canSubmit: () => true, isLastQuestion: () => true,
    statusAt: () => 'correct', answeredCount: () => 1
  };
  const regions = UI.renderQuizRegions(engine, {
    favorited: false,
    reviewState: { lapses: 9, stability: 2 },
    reviewHistory: [{ r: 1, t: 1000 }, { r: 3, t: 2000 }, { r: 3, t: 3000 }]
  });
  const keys = regions.map((r) => r.key);
  ok(keys.indexOf('quiz-history') >= 0, '已答且有历史：含 quiz-history 区域');
  const head = regions.find((r) => r.key === 'quiz-head').html;
  ok(head.indexOf('leech-badge') >= 0, 'lapses≥8 显示难卡标记');
  ok(head.indexOf('累计遗忘 9 次') >= 0, '难卡 title 含遗忘次数');
  const taggedHead = UI.renderQuizRegions(engine, {
    favorited: false, reviewState: { lapses: 2, leech: true }, settings: { leechThreshold: 8, leechAction: 'tag' }
  }).find((r) => r.key === 'quiz-head').html;
  ok(taggedHead.indexOf('leech-badge') >= 0, 'leech=true（阈值未达）仍显示已标记徽标');
  ok(taggedHead.indexOf('已标记为难卡') >= 0, 'tag 动作徽标 title 明示动作结果');
  // 动作切回 none：state.leech 历史数据保留，但文案必须按当前动作渲染
  const staleHead = UI.renderQuizRegions(engine, {
    favorited: false, reviewState: { lapses: 2, leech: true }, settings: { leechThreshold: 8, leechAction: 'none' }
  }).find((r) => r.key === 'quiz-head').html;
  ok(staleHead.indexOf('leech-badge') >= 0, 'none 动作：历史 leech=true 仍显示难卡徽标');
  ok(staleHead.indexOf('已标记为难卡') < 0 && staleHead.indexOf('累计遗忘 2 次，建议拆分或重学') >= 0,
    'none 动作：title 回到「累计遗忘 N 次，建议拆分或重学」');
  const defaultHead = UI.renderQuizRegions(engine, {
    favorited: false, reviewState: { lapses: 2, leech: true }
  }).find((r) => r.key === 'quiz-head').html;
  ok(defaultHead.indexOf('已标记为难卡') < 0 && defaultHead.indexOf('累计遗忘 2 次') >= 0,
    '未配置动作（默认 none）：不渲染「已标记为难卡」');
  const hist = regions.find((r) => r.key === 'quiz-history').html;
  ok(hist.indexOf('评分 3 次') >= 0 && hist.indexOf('又忘 1') >= 0 && hist.indexOf('良好 2') >= 0, '历史含次数与四档分布');
  ok(hist.indexOf('最近') >= 0, '历史含最近一次时间');

  const noHist = UI.renderQuizRegions(engine, { favorited: false });
  eq(noHist.map((r) => r.key).indexOf('quiz-history'), -1, '无历史快照时不渲染历史区');
}

section('可访问性：选项 radio/checkbox 语义 + 作答后禁用（P3）');
{
  const sq = { type: 'single', question: '单选语义', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' };
  const mk = (q, answered) => ({
    mode: 'practice', questions: [q], currentIndex: 0,
    results: [answered ? { isCorrect: true, correctAnswer: 'A', userAnswer: 'A', analysis: '' } : null],
    answers: [answered ? 'A' : undefined],
    getCurrentQuestion: () => q,
    getProgress: () => ({ current: 1, total: 1, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => answered, canSubmit: () => false, isLastQuestion: () => true,
    statusAt: () => (answered ? 'correct' : 'empty'), answeredCount: () => (answered ? 1 : 0)
  });
  const fresh = UI.renderQuiz(mk(sq, false), {});
  ok(fresh.indexOf('role="radio"') >= 0, '单选选项 role=radio');
  ok(fresh.indexOf('tabindex="0"') >= 0, '未作答选项可键盘聚焦（tabindex=0）');
  ok(fresh.indexOf('aria-checked="false"') >= 0, '未选中 aria-checked=false');

  const done = UI.renderQuiz(mk(sq, true), {});
  ok(done.indexOf('aria-checked="true"') >= 0, '已选 aria-checked=true');
  ok(done.indexOf('tabindex="-1"') >= 0 && done.indexOf('aria-disabled="true"') >= 0, '作答后选项移出 Tab 序列并标记禁用');

  const mq = { type: 'multi', question: '多选语义', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'AB' };
  ok(UI.renderQuiz(mk(mq, false), {}).indexOf('role="checkbox"') >= 0, '多选选项 role=checkbox');
}

section('未作答统计 + 交卷/下一题分离（防误点回归）');
{
  const qs = [
    { type: 'single', question: '题1', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
    { type: 'judge', question: '题2', answer: '正确' }
  ];
  const engine = {
    mode: 'exam', questions: qs, currentIndex: 0,
    results: [{ isCorrect: true, correctAnswer: 'A', userAnswer: 'A', analysis: '' }, null],
    answers: ['A', undefined],
    getCurrentQuestion: () => qs[0],
    getProgress: () => ({ current: 1, total: 2, percentage: 0 }),
    getScore: () => ({ score: 10, correct: 1, wrong: 0 }),
    hasAnswered: () => true, canSubmit: () => true, isLastQuestion: () => false,
    statusAt: (i) => (i === 0 ? 'answered' : 'empty'), answeredCount: () => 1
  };
  const regions = UI.renderQuizRegions(engine, { favorited: false });
  const head = regions.find((r) => r.key === 'quiz-head').html;
  ok(head.indexOf('○ 未答 1') >= 0, '答题头显示未作答数（2 题已答 1）');

  const actions = regions.find((r) => r.key === 'quiz-actions').html;
  ok(actions.indexOf('class="quiz-actions-main"') >= 0, '主操作独立容器');
  ok(actions.indexOf('class="quiz-actions-end"') >= 0, '交卷/结束练习独立容器');
  ok(actions.indexOf('quiz-actions-main') < actions.indexOf('下一题'), '「下一题」在主动作区');
  ok(actions.indexOf('下一题') < actions.indexOf('quiz-actions-end'), '「下一题」与交卷区分隔');
  ok(actions.indexOf('quiz-actions-end') < actions.indexOf('交卷'), '「交卷」位于独立末栏');

  const card = regions.find((r) => r.key === 'quiz-card');
  ok(card.frame.indexOf('data-sub="ac-unanswered"') >= 0, '答题卡帧含未答计数子区域');
  eq(card.sub.find((s) => s.key === 'ac-unanswered').html, '1', '答题卡未答子区域计数为 1');
  ok(card.frame.indexOf('未答 <span data-sub="ac-unanswered">') >= 0, '答题卡摘要含未答文案');

  const examResult = UI.renderResult({
    mode: 'exam', questions: qs, results: engine.results,
    getScore: () => ({ score: 10, correct: 1, wrong: 0, partial: 0, pending: 1, unanswered: 1, pendingSelfAssess: 0, accuracy: 100 }),
    breakdown: () => ({ byType: {}, byCategory: [], byDifficulty: [] })
  }, { name: 'B' }, {});
  ok(examResult.indexOf('1 道题未作答（客观题已计为错误') >= 0, '考试结果页未作答注明已计为错误');
}

section('错题本/收藏夹：简答题解析展示（回归）');
{
  const essay = { type: 'essay', question: '简答解析题', reference_answer: '参考答案XYZ', analysis: '解析ABC' };
  const answerText = UI.renderAnswerText(essay);
  ok(answerText.indexOf('参考答案：参考答案XYZ') >= 0, '简答：参考答案可见');
  ok(answerText.indexOf('解析：解析ABC') >= 0, '简答：解析可见');
  const wrong = UI.renderWrongList([{ questionKey: 'k-essay', question: essay, wrongCount: 1 }], 0);
  ok(wrong.indexOf('解析：解析ABC') >= 0, '错题本简答：解析可见');
  const fav = UI.renderFavoritesList([{ questionKey: 'k-essay', question: essay, addedAt: 0 }], 0);
  ok(fav.indexOf('解析：解析ABC') >= 0, '收藏夹简答：解析可见');
  const noAnalysis = UI.renderAnswerText({ type: 'essay', question: 'x', reference_answer: '参考' });
  ok(noAnalysis.indexOf('解析：') < 0, '简答：无解析时不渲染空标签');
}

section('作答反馈位置：解析在操作按钮与答题卡之上');
{
  const q1 = { type: 'single', question: '位置题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A', analysis: '解析位置ABC' };
  const q2 = { type: 'judge', question: '位置题二', answer: 'A' };
  const engine = {
    mode: 'practice', questions: [q1, q2], currentIndex: 0,
    results: [{ isCorrect: true, correctAnswer: 'A', userAnswer: 'A', analysis: '解析位置ABC' }, null],
    answers: ['A', undefined],
    getCurrentQuestion: () => q1,
    getProgress: () => ({ current: 1, total: 2, percentage: 50 }),
    getScore: () => ({ score: 10, correct: 1, wrong: 0 }),
    hasAnswered: () => true, canSubmit: () => true, isLastQuestion: () => false,
    statusAt: (i) => (i === 0 ? 'correct' : 'empty'), answeredCount: () => 1
  };
  const regions = UI.renderQuizRegions(engine, {});
  const keys = regions.map((r) => r.key);
  ok(keys.indexOf('quiz-feedback') >= 0, '已答：含反馈区');
  ok(keys.indexOf('quiz-feedback') < keys.indexOf('quiz-actions'), '反馈区在操作按钮之前');
  ok(keys.indexOf('quiz-feedback') < keys.indexOf('quiz-card'), '反馈区在答题卡之前');
  const html = UI.renderQuiz(engine, {});
  ok(html.indexOf('解析：解析位置ABC') >= 0, '解析文本可见');
  ok(html.indexOf('解析：解析位置ABC') < html.indexOf('答题卡'), '解析位于答题卡之前');
  ok(html.indexOf('解析：解析位置ABC') < html.indexOf('data-action="next"'), '解析位于「下一题」按钮之前');
}

section('答题卡格级增量：帧稳定 + 子区域仅变化一格 + 计数（阶段 A）');
{
  const sA = { type: 'single', question: 'A', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' };
  const sB = { type: 'judge', question: 'B', answer: 'A' };
  const qs = [sA, sB, sA];
  const mk = (idx, done) => ({
    mode: 'practice', questions: qs, currentIndex: idx,
    results: qs.map(() => null), answers: qs.map(() => undefined),
    getCurrentQuestion: () => qs[idx],
    getProgress: () => ({ current: idx + 1, total: qs.length, percentage: 0 }),
    getScore: () => ({ score: 0, correct: 0, wrong: 0 }),
    hasAnswered: () => false, canSubmit: () => true, isLastQuestion: () => idx === qs.length - 1,
    statusAt: (i) => (i === idx ? 'correct' : 'empty'),
    answeredCount: () => done
  });
  const cardOf = (rs) => rs.filter((r) => r.key === 'quiz-card')[0];

  const r1 = UI.renderQuizRegions(mk(0, 0), {});
  const c1 = cardOf(r1);
  ok(!!c1 && !!c1.frame && !!c1.sub, '答题卡区域含 frame + sub（格级增量）');
  ok(c1.frame.indexOf('ac-cell') < 0, '帧不含格子状态（结构稳定，跨作答不变）');
  ok(c1.frame.indexOf('data-sub="ac-grid"') >= 0 && c1.frame.indexOf('data-sub="ac-count"') >= 0, '帧含子区域容器 ac-grid / ac-count');
  eq(c1.sub.map((s) => s.key).join(','), 'ac-count,ac-unanswered,ac-cell-0,ac-cell-1,ac-cell-2', '子区域键序：已答/未答计数 + 逐格');
  eq(c1.sub.map((s) => s.into).join(','), 'ac-count,ac-unanswered,ac-grid,ac-grid,ac-grid', '子区域容器归属正确');
  ok(c1.html.indexOf('ac-cell ac-correct cur') >= 0, '整块 html 仍带状态类（向后兼容拼接）');
  eq(UI.renderQuizRegions(mk(0, 0), {}).map((r) => r.html).join(''), UI.renderQuiz(mk(0, 0), {}), '卡区域 html 拼接 = renderQuiz 整块');

  // 跳到第 2 题并已答：帧不变；子区域仅「计数 + 旧当前格 + 新当前格」变化，其余格保持原节点
  const snap1 = DP.snapshot(r1);
  const r2 = UI.renderQuizRegions(mk(1, 1), {});
  const c2 = cardOf(r2);
  eq(c2.frame, c1.frame, '帧跨作答/跳题逐字节不变（顶层对账稳定命中 quiz-card）');
  const base = {}; c1.sub.forEach((s) => { base[s.key] = s.html; });
  const changedSub = c2.sub.filter((s) => base[s.key] !== s.html).map((s) => s.key).sort();
  deepEq(changedSub, ['ac-cell-0', 'ac-cell-1', 'ac-count', 'ac-unanswered'], '子区域仅「已答/未答计数 + 受影响两格」变化，其余格不重建');
  ok(DP.plan(snap1, r2).unchanged.indexOf('quiz-card') >= 0, 'plan：答题卡在 unchanged（整卡不重建）');
}

section('C007：IDB 回落提示文案（三类原因可见且可重试）');
{
  ['idb-unavailable', 'idb-empty', 'idb-read-failed'].forEach((reason) => {
    const text = UI.fallbackBanner(reason);
    ok(text.length > 0, reason + '：有可见文案');
    ok(text.indexOf('IndexedDB') >= 0, reason + '：点名 IndexedDB');
    ok(text.indexOf('兼容模式') >= 0, reason + '：说明已切到兼容模式');
    ok(text.indexOf('重试') >= 0, reason + '：给出重试路径');
  });
  eq(UI.fallbackBanner(''), '', '空原因返回空串（不误报）');
  eq(UI.fallbackBanner('no-indexeddb'), '', '未归一的历史原因不产生误导文案');
}

section('C009 存储健康卡：渲染不触发全量统计 + IDB 不误判满格');
{
  const Q = QB.Quota;
  const origView = Q.view;
  const origUsage = Q.usageBytes;
  let usageCalls = 0;
  Q.usageBytes = function () { usageCalls += 1; return origUsage.apply(Q, arguments); };
  // 旧实现从 QB.Storage.usageBytes 走（不是 QB.Quota），两处都盯住
  const S = QB.Storage;
  const origStorageUsage = S.usageBytes;
  let storageUsageCalls = 0;
  S.usageBytes = function () { storageUsageCalls += 1; return origStorageUsage.apply(S, arguments); };
  const counts = { total: 10, byType: { single: 4, judge: 2, multi: 2, fill: 1, essay: 1 } };
  const bank = { name: 'C009 健康卡' };
  // 1) 快照未就绪 → 「计算中」，且不触发全量统计
  Q.view = () => ({ ready: false, backend: 'ls', usedBytes: 0, limitBytes: null, ratio: null });
  for (let i = 0; i < 50; i++) UI.renderHome(bank, counts);
  eq(usageCalls, 0, '未就绪时渲染 50 次：usageBytes 调用 0 次');
  ok(UI.renderHome(bank, counts).indexOf('正在计算存储用量') >= 0, '未就绪显示「计算中」而非错误数字');
  // 2) LS 5MB / 90% → 仍标 danger（阈值行为不回归）
  Q.view = () => ({ ready: true, backend: 'ls', usedBytes: 4.5 * 1024 * 1024, limitBytes: 5 * 1024 * 1024, ratio: 0.9 });
  const lsHtml = UI.renderHome(bank, counts);
  ok(lsHtml.indexOf('storage-health danger') >= 0, 'LS 90% 仍标 danger');
  // 3) IDB 6MB / 600MB → 1%，不误判满格
  Q.view = () => ({ ready: true, backend: 'idb', usedBytes: 6 * 1024 * 1024, limitBytes: 600 * 1024 * 1024, ratio: 0.01 });
  const idbHtml = UI.renderHome(bank, counts);
  ok(idbHtml.indexOf('danger') < 0, 'IDB 6MB 不被判满格（旧实现按 5MB 配额会 100% 红）');
  ok(idbHtml.indexOf('（1%）') >= 0, '按浏览器真实配额显示 1%');
  ok(idbHtml.indexOf('IndexedDB') >= 0, '健康卡标明 IndexedDB 后端');
  // 4) IDB 上限未知 → 不显示百分比、不报红
  Q.view = () => ({ ready: true, backend: 'idb', usedBytes: 6 * 1024 * 1024, limitBytes: null, ratio: null });
  const unkHtml = UI.renderHome(bank, counts);
  ok(unkHtml.indexOf('上限由浏览器管理') >= 0, '上限未知时明确说明，不套 LS 配额');
  ok(unkHtml.indexOf('danger') < 0, '上限未知时不报红');
  eq(usageCalls, 0, '所有渲染路径合计 usageBytes 调用 0 次');
  eq(storageUsageCalls, 0, '渲染路径不再调用 QB.Storage.usageBytes()（全量序列化已移出热路径）');
  Q.view = origView;
  Q.usageBytes = origUsage;
  S.usageBytes = origStorageUsage;
}

section('C010 一键组卷入口（首页 + 错题页共用同一 action）');
{
  const byType = {};
  QB.CONFIG.TYPES.forEach((t) => { byType[t] = 1; });
  const counts = { total: QB.CONFIG.TYPES.length, byType: byType, dueReview: 0, queue: { total: 0 } };
  const home = UI.renderHome({ name: '入口库' }, counts);
  ok(home.indexOf('data-action="start-smart-practice"') >= 0, '首页菜单含 start-smart-practice');
  ok(home.indexOf('错题+薄弱') >= 0, '首页入口文案含「错题+薄弱」');
  const regions = UI.renderWrongListRegions([{
    questionKey: 'h1',
    wrongCount: 1,
    question: { type: 'single', question: '入口题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' }
  }], 0);
  const toolbar = regions.find((r) => r.key === 'wrong-toolbar');
  ok(toolbar && toolbar.html.indexOf('data-action="start-smart-practice"') >= 0, '错题页工具栏含同一 action');
}

section('首页延后统计：首帧显式占位（方案 A）');
{
  const pending = UI.renderHome({ name: '占位库' }, { total: 40, byType: {}, dueReview: 0, statsReady: false });
  ok(pending.indexOf('题型统计中…') >= 0, '未就绪：题型分布显示「题型统计中…」而非 0');
  ok(pending.indexOf('统计中…') >= 0, '未就绪：今日到期显示「统计中…」');
  ok(pending.indexOf('0 题到期') < 0, '未就绪：不渲染「0 题到期」');
  ok(/class="menu-item hot"[^>]*data-action="start-review"/.test(pending), '未就绪：今日复习仍标 hot');
  ok(pending.indexOf('题目总数：<b>40</b>') >= 0, '未就绪：总数仍是 O(1) 精确值');
  const ready = UI.renderHome({ name: '就绪库' }, { total: 40, byType: { single: 40 }, dueReview: 3, statsReady: true });
  ok(ready.indexOf('题型统计中…') < 0 && ready.indexOf('统计中…') < 0, '已就绪：不出现占位文案');
  ok(/class="menu-item hot"[^>]*data-action="start-review"/.test(ready), '已就绪：有到期 → hot');
  const noDue = UI.renderHome({ name: '无到期' },
    { total: 5, byType: { single: 5 }, dueReview: 0, statsReady: true, queue: { total: 0 } });
  ok(noDue.indexOf('class="menu-item hot"') < 0, '已就绪且队列为 0 → 不标 hot');
  const failed = UI.renderHome({ name: '失败库' },
    { total: 40, byType: {}, dueReview: 0, statsReady: false, statsError: true });
  ok(failed.indexOf('统计失败') >= 0 && failed.indexOf('统计中…') < 0, '统计失败：文案不再谎称「统计中」');
  ok(/class="menu-item hot"[^>]*data-action="start-review"/.test(failed), '统计失败：今日复习仍标 hot');
}

section('C011 分享入口与 manifest.packageId 展示');
{
  const counts = { total: 1, byType: { single: 1 }, dueReview: 0 };
  const home = UI.renderHome({ name: '分享入口库' }, counts);
  ok(home.indexOf('data-action="bank-share"') >= 0, '首页数据管理含 bank-share 入口');
  ok(home.indexOf('分享链接/码') >= 0, '分享入口文案可见');
  const html = UI.renderImportChecksum({
    manifest: {
      packageId: 'pkg-0123456789abcdef', version: '1.0.0', title: '分享包',
      questionCount: 1, checksum: '3:abcdef0123456789', author: ''
    },
    manifestChecksumOk: true, manifestOk: true
  });
  ok(html.indexOf('pkg-0123456789abcdef') >= 0, '导入预览显示 manifest.packageId');
}

section('C012 作答反馈：本地批注只读展示（含材料题父题批注）');
{
  const q = {
    type: 'single', question: '批注反馈题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A',
    annotation: '批注：<script>alert(1)</script>\n第二行'
  };
  const engine = {
    mode: 'practice', questions: [q], currentIndex: 0,
    results: [{ isCorrect: true, correctAnswer: 'A', userAnswer: 'A', analysis: '' }],
    answers: ['A'],
    getCurrentQuestion: () => q,
    getProgress: () => ({ current: 1, total: 1, percentage: 100 }),
    getScore: () => ({ score: 10, correct: 1, wrong: 0 }),
    hasAnswered: () => true, canSubmit: () => true, isLastQuestion: () => true,
    statusAt: () => 'correct', answeredCount: () => 1
  };
  const html = UI.renderQuiz(engine, {});
  ok(html.indexOf('class="analysis annotation"') >= 0, '反馈区含批注块（analysis annotation）');
  ok(html.indexOf('批注：&lt;script&gt;alert(1)&lt;/script&gt;') >= 0, '批注文本展示且 <script> 被转义');
  ok(html.indexOf('批注：<script>') < 0, '批注不注入原始脚本标签');
  ok(html.indexOf('第二行') >= 0, '批注换行内容保留');

  const mq = {
    type: 'material', material: '共享材料', annotation: '父题批注XYZ',
    children: [{ type: 'judge', question: '小问', options: [], answer: '正确' }]
  };
  const mEngine = {
    mode: 'practice', questions: [mq], currentIndex: 0,
    results: [{ isCorrect: true, correctAnswer: '正确', userAnswer: '正确', children: [{ isCorrect: true, correctAnswer: '正确', userAnswer: '正确', score: 10, earned: 10 }] }],
    answers: [true],
    getCurrentQuestion: () => mq,
    getProgress: () => ({ current: 1, total: 1, percentage: 100 }),
    getScore: () => ({ score: 10, correct: 1, wrong: 0 }),
    hasAnswered: () => true, canSubmit: () => true, isLastQuestion: () => true,
    statusAt: () => 'correct', answeredCount: () => 1
  };
  ok(UI.renderQuiz(mEngine, {}).indexOf('父题批注XYZ') >= 0, '材料题总评展示父题批注');
}

section('缺陷③：有预测数据时 renderStats 仍保留 FSRS 个性化入口');
{
  const fsrsInfo = {
    samples: 120, threshold: 100,
    trained: { improvement: 0.12, samples: 120 },
    scopes: [{ id: '', label: '全局', active: true }], scopeLabel: '全局'
  };
  const forecast = {
    days: [{ label: '今天', count: 3 }, { label: '1天后', count: 2 }],
    learned: 10, tracked: 20, newCount: 5
  };
  const plan = { settings: { newPerDay: 20, reviewPerDay: 100 } };
  const html = UI.renderStats([], forecast, fsrsInfo, plan);
  ok(html.indexOf('data-action="fsrs-train"') >= 0 && html.indexOf('FSRS 个性化参数') >= 0,
    '有预测数据时仍渲染 FSRS 个性化参数卡与训练入口（红：旧实现被 forecast 分支覆盖）');
  ok(html.indexOf('复习调度（FSRS）') >= 0 && html.indexOf('data-action="review-settings"') >= 0,
    '有预测数据时预测卡与「调整复习设置」入口同时在（两张卡不互斥）');
}

section('Q-H05：嵌套弹窗分层（父层 DOM 与 onClose 不被覆盖）');
{
  const savedDoc = globalThis.document;
  const layers = [];
  const mkEl = () => ({
    className: '', innerHTML: '', hidden: false, offsetParent: null, parentNode: null,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    setAttribute() {}, removeAttribute() {}, focus() {},
    contains() { return false; }
  });
  const root = {
    hidden: true, onkeydown: null,
    get innerHTML() { return layers.map((el) => el.innerHTML).join(''); },
    set innerHTML(v) { layers.length = 0; },
    appendChild(el) { el.parentNode = root; layers.push(el); return el; },
    removeChild(el) { const i = layers.indexOf(el); if (i >= 0) layers.splice(i, 1); el.parentNode = null; return el; },
    querySelector(sel) { return sel === '.modal' ? (layers[layers.length - 1] || null) : null; },
    setAttribute() {}, removeAttribute() {}
  };
  globalThis.document = {
    createElement() { return mkEl(); },
    getElementById(id) { return id === 'modal-root' ? root : null; },
    activeElement: null,
    body: { contains() { return false; } }
  };
  const closed = [];
  try {
    UI.openModal('<h3>父弹窗</h3>', null, () => closed.push('parent'));
    UI.openModal('<h3>子弹窗</h3>', null, () => closed.push('child'));
    eq(closed.length, 0, '嵌套打开时父层 onClose 不被覆盖触发（旧单槽会立即丢钩子）');
    eq(layers.length, 2, '嵌套 openModal 压入两层（父层 DOM 未被销毁）');
    ok(layers[0].innerHTML.indexOf('父弹窗') >= 0, '父层内容仍在（不重建 innerHTML）');
    eq(layers[0].hidden, true, '父层被隐藏但保留在栈中');
    UI.closeModal();
    eq(closed.join(','), 'child', 'closeModal 只触发最上层的 onClose');
    eq(layers.length, 1, '关闭子层后父层仍在栈中');
    eq(layers[0].hidden, false, '父层重新可见');
    eq(root.hidden, false, '父层可见时 modal-root 不隐藏');
    UI.closeModal();
    eq(closed.join(','), 'child,parent', '关闭父层触发其 onClose（父 Promise 可 settle）');
    eq(root.hidden, true, '栈空后 modal-root 隐藏');
  } finally {
    globalThis.document = savedDoc;
  }
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('UI 渲染器弹窗构建单元测试全部通过 ✅');
}
