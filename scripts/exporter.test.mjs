/**
 * 导出功能单元测试（独立 runner，Node 执行）
 * 覆盖：
 *   1. Markdown 导入器：行清洗、前言忽略、五题型解析
 *   2. 导出四格式（JSON/CSV/Markdown/TXT）× 五题型：结构正确
 *   3. 导出 → 再导入往返：题量、题型分布、逐题判分答案保持一致
 *   4. CSV 特殊字符转义（逗号 / 双引号 / 换行）
 *   5. 错题导出（错误次数列/wrongCount）、收藏夹收集器
 *   6. 选项乱序不影响导出（库内原序保持）
 *   7. 注册表：格式数、非法 kind/format 抛错
 * 运行：node scripts/exporter.test.mjs
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');
const { QB } = await createHarness(QB_DIR);

/* ---------------- 断言框架 ---------------- */
let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
function throws(fn, label) {
  let t = false;
  try { fn(); } catch (e) { t = true; }
  ok(t, label);
}
async function throwsAsync(fn, label) {
  let t = false;
  try { await fn(); } catch (e) { t = true; }
  ok(t, label);
}

/* ---------------- 夹具（六题，覆盖五题型 + 特殊字符） ---------------- */
const FIXTURES = [
  { type: 'judge', question: 'JS 中 null === undefined 的结果为 true。', answer: '错误', analysis: '严格相等下二者不同', category: '前端基础' },
  { type: 'single', question: 'HTTP 协议的默认端口是？', options: [
    { letter: 'A', text: '21' }, { letter: 'B', text: '80' }, { letter: 'C', text: '443' }, { letter: 'D', text: '8080' }
  ], answer: 'B', category: '网络' },
  { type: 'multi', question: '以下属于 JavaScript 基本类型的是？', options: [
    { letter: 'A', text: 'string' }, { letter: 'B', text: 'object' }, { letter: 'C', text: 'number' }, { letter: 'D', text: 'boolean' }
  ], answer: 'ACD', category: '前端基础', difficulty: 4, tags: ['基础', '高频考点'] },
  { type: 'fill', question: 'Python 中定义函数用 ____ 关键字，返回值用 ____ 关键字。',
    blanks: [{ answer: 'def' }, { answer: 'return' }], answer: 'def；return', category: 'Python' },
  { type: 'essay', question: '简述什么是事件循环（Event Loop）。', reference_answer: '事件循环是 JS 处理异步任务的机制，负责执行宏任务与微任务队列。', category: '前端基础' },
  { type: 'single', question: 'CSV 特殊字符题：包含逗号, 双引号" 与中文；', options: [
    { letter: 'A', text: '选项"甲"' }, { letter: 'B', text: '选项,乙' }
  ], answer: 'A', analysis: '解析第一行\n解析第二行', category: '转义' }
];

function byType(qs) {
  const c = {};
  qs.forEach((q) => { c[q.type] = (c[q.type] || 0) + 1; });
  return c;
}
/** 用题目自身的标准答案作答，必须判对（essay 比对参考答案文本） */
function assertSelfConsistent(qs, labelPrefix) {
  qs.forEach((q) => {
    if (q.type === 'essay') {
      ok(!!q.reference_answer, labelPrefix + ' 简答保留参考答案：' + q.question.slice(0, 12));
      return;
    }
    let userAnswer;
    if (q.type === 'judge') userAnswer = QB.parseBoolean(q.answer);
    else if (q.type === 'multi') userAnswer = QB.normalizeLetters(q.answer).split('');
    else if (q.type === 'single') userAnswer = QB.normalizeLetters(q.answer);
    else userAnswer = (q.blanks || []).map((b) => b.answer);
    eq(QB.judgeAnswer(q, userAnswer).isCorrect, true, labelPrefix + ' 答案仍判对：[' + q.type + '] ' + q.question.slice(0, 14));
  });
}

/* ---------------- 准备数据 ---------------- */
QB.DB.init();
const bank = await QB.DB.banks.create({ name: '导出单测库', category: 'test' });
await QB.DB.questions.insertMany(bank.id, FIXTURES, { dedupe: false });

/* ================= 1. Markdown 导入器（直接解析） ================= */
section('Markdown 导入：行清洗');
eq(QB.MdImporter.stripLine('## 1. 题干'), '1. 题干', '剥离标题井号');
eq(QB.MdImporter.stripLine('- **A.** 选项甲'), 'A. 选项甲', '剥离列表符与加粗（选项行）');
eq(QB.MdImporter.stripLine('**答案：C**'), '答案：C', '剥离答案行加粗');
eq(QB.MdImporter.stripLine('> 解析：参见教材'), '解析：参见教材', '剥离引用前缀');
eq(QB.MdImporter.stripLine('---'), '', '水平分隔线丢弃');
eq(QB.MdImporter.stripLine('填空题干保持 ____ 不变'), '填空题干保持 ____ 不变', '下划线空位标记保留');
eq(QB.MdImporter.stripLine('`def` 是关键字'), 'def 是关键字', '剥离行内代码反引号');

section('Markdown 导入：完整文档解析（五题型）');
const mdDoc = [
  '# 我的题单',
  '',
  '> 导出时间：2026-10-13　来源：淬题',
  '',
  '---',
  '',
  '## 1. [判断] 地球是太阳系的行星。',
  '**答案：正确**',
  '> 解析：天文常识',
  '',
  '## 2. [单选] 下列哪个是质数？',
  '- **A.** 4',
  '- **B.** 6',
  '- **C.** 7',
  '- **D.** 9',
  '**答案：C**',
  '> 分类：数学',
  '',
  '## 3. [多选] 以下是偶数的是？',
  '- **A.** 2',
  '- **B.** 3',
  '- **C.** 4',
  '- **D.** 5',
  '**答案：AC**',
  '',
  '## 4. [填空] 定义函数用 ____ 关键字，返回用 ____。',
  '**答案：def；return**',
  '',
  '## 5. [简答] 简述什么是闭包。',
  '**答案：闭包是引用了自由变量的函数。**'
].join('\n');

const mdRes = await QB.MdImporter.parse({ text: mdDoc, fileName: 'manual.md' });
eq(mdRes.format, 'markdown', 'format = markdown');
eq(mdRes.questions.length, 5, '解析出 5 题（前言标题被忽略）');
const mdTypes = byType(mdRes.questions);
eq(mdTypes.judge, 1, 'md：判断 1');
eq(mdTypes.single, 1, 'md：单选 1');
eq(mdTypes.multi, 1, 'md：多选 1');
eq(mdTypes.fill, 1, 'md：填空 1');
eq(mdTypes.essay, 1, 'md：简答 1');
const md2 = mdRes.questions[1];
eq(md2.question, '下列哪个是质数？', 'md：单选题干正确（内联题型被剥离）');
eq(md2.options.length, 4, 'md：单选 4 个选项');
eq(md2.answer, 'C', 'md：单选答案 C');
eq(md2.category, '数学', 'md：分类行被识别');
eq(mdRes.questions[0].answer, '正确', 'md：判断答案归一为「正确」');
const md4 = mdRes.questions[3];
eq(md4.blanks.length, 2, 'md：填空拆出 2 个空');
eq(md4.blanks[0].answer + '/' + md4.blanks[1].answer, 'def/return', 'md：填空答案正确');
eq(mdRes.questions[4].reference_answer, '闭包是引用了自由变量的函数。', 'md：简答参考答案');
eq(QB.MdImporter.toLines('').length, 0, 'toLines 空文档返回空数组');
await throwsAsync(() => QB.MdImporter.parse({ text: '', fileName: 'e.md' }), '空内容 parse 抛错');
ok(QB.Importers.has('md') && QB.Importers.has('markdown'), 'registry 注册 md / markdown 扩展名');

/* ================= 2. 导出收集 ================= */
section('导出对象收集');
const payload = await QB.Exporters.collect('bank', bank);
eq(payload.entries.length, 6, 'collect(bank) 收集 6 题');
eq(payload.kind, 'bank', 'payload.kind = bank');
ok(payload.entries[0].question && payload.bank.id === bank.id, '载荷含题目与题库信息');

/* ================= 3. JSON 导出与往返 ================= */
section('JSON 导出');
const jsonBuilt = QB.Exporters.buildContent('json', payload);
eq(jsonBuilt.ext, 'json', 'JSON ext');
ok(jsonBuilt.mime.indexOf('application/json') === 0, 'JSON mime');
const jsonObj = JSON.parse(jsonBuilt.content);
eq(jsonObj.app, QB.CONFIG.APP_NAME, 'JSON 含 app 标识');
eq(jsonObj.questions.length, 6, 'JSON 6 题');
eq(byType(jsonObj.questions).fill, 1, 'JSON 填空 1');
const jsonRt = (await QB.JsonImporter.parse({ text: jsonBuilt.content, fileName: 'rt.json' })).questions;
eq(jsonRt.length, 6, 'JSON 往返：仍 6 题');
assertSelfConsistent(jsonRt, 'JSON 往返');
// bank.sched（可选）：设置后才出现在 bank.json；未设置时旧结构不变
const schedPayload = await QB.Exporters.collect('bank', Object.assign({}, bank, {
  sched: QB.SchedSettings.normalize({ requestRetention: 0.85, maximumIntervalDays: 200, learningSteps: [30, 120], leechThreshold: 6 })
}));
const schedJson = JSON.parse(QB.Exporters.buildContent('json', schedPayload).content);
eq(schedJson.bank.sched.requestRetention, 0.85, 'JSON bank.sched.requestRetention 随导出');
eq(JSON.stringify(schedJson.bank.sched.learningSteps), '[30,120]', 'JSON bank.sched.learningSteps（秒）随导出');
eq(schedJson.bank.sched.maximumIntervalDays, 200, 'JSON bank.sched.maximumIntervalDays 随导出');
ok(!('sched' in jsonObj.bank), '未设置调度时 JSON bank 结构不变（旧包兼容）');

/* ================= 4. CSV 导出、转义与往返 ================= */
section('CSV 导出');
const csvBuilt = QB.Exporters.buildContent('csv', payload);
ok(csvBuilt.content.charCodeAt(0) === 0xFEFF, 'CSV 以 UTF-8 BOM 开头');
const csvLines = csvBuilt.content.split(/\r\n/).filter((l) => l.length);
eq(csvLines.length, 7, 'CSV 表头 + 6 数据行 = 7 行');
const csvHeader = csvLines[0].replace(/^\uFEFF/, '').split(',');
eq(csvHeader[0], '题型', 'CSV 首列「题型」');
eq(csvHeader[1], '题目', 'CSV 第二列「题目」');
eq(csvHeader.length, 34, '题库导出 CSV 为 34 列（26 选项列 + 难度/标签，无「错误次数」，Q-M14）');
ok(csvHeader.includes('难度') && csvHeader.includes('标签'), 'CSV 表头含 难度/标签');
// 特殊字符行：应被双引号包裹，内部引号成对转义
const specialLine = csvLines.find((l) => l.indexOf('CSV 特殊字符题') >= 0);
ok(specialLine && specialLine.indexOf('"CSV 特殊字符题') >= 0, '含逗号/引号的题干字段被引号包裹');
ok(specialLine.indexOf('""') >= 0, '内部双引号被转义为 ""');
const csvRt = (await QB.CsvImporter.parse({ text: csvBuilt.content.replace(/^\uFEFF/, ''), fileName: 'rt.csv' })).questions;
eq(csvRt.length, 6, 'CSV 往返：仍 6 题');
const specialBack = csvRt.find((q) => q.question.indexOf('CSV 特殊字符题') === 0);
ok(!!specialBack, 'CSV 往返：特殊字符题存在');
eq(specialBack.question, FIXTURES[5].question, 'CSV 往返：题干逗号/引号/中文还原');
ok(specialBack.options.some((o) => o.text === '选项"甲"'), 'CSV 往返：选项内引号还原');
ok(specialBack.options.some((o) => o.text === '选项,乙'), 'CSV 往返：选项内逗号还原');
ok(specialBack.analysis === '解析第一行\n解析第二行', 'CSV 往返：解析中的换行还原');
const metaMulti = csvRt.find((q) => q.question === '以下属于 JavaScript 基本类型的是？');
eq(metaMulti.difficulty, 4, 'CSV 往返：难度保留（4）');
ok(metaMulti.tags.join('、') === '基础、高频考点', 'CSV 往返：标签保留（、分隔）');
assertSelfConsistent(csvRt, 'CSV 往返');

// 解析类合并文本：导出为单列「解析」，再导入应原样保留分段（不拆回多列）
section('CSV 公式注入防护');
{
  const payload = {
    kind: 'bank', bank: { name: '注入测试' },
    entries: [{ question: { type: 'judge', question: '=HYPERLINK("http://evil")', options: [], answer: '正确' }, meta: {} }]
  };
  const csv = QB.Exporters.buildContent('csv', payload).content;
  const line = csv.split(/\r\n/).find((l) => l.indexOf('HYPERLINK') >= 0) || '';
  ok(line.indexOf("'=HYPERLINK") >= 0, "以 = 开头的题干导出前置单引号（Excel 不执行公式）");

  // L-24：\t / \r 开头的单元格同样加防护前缀；负数值保持原样（不加前缀）
  const guardPayload = {
    kind: 'bank', bank: { name: '前缀集' },
    entries: [
      { question: { type: 'judge', question: '\t=1+1', options: [], answer: '正确' }, meta: {} },
      { question: { type: 'judge', question: '\r=cmd', options: [], answer: '正确' }, meta: {} },
      { question: { type: 'judge', question: '-5', options: [], answer: '正确' }, meta: {} }
    ]
  };
  const guarded = QB.Exporters.buildContent('csv', guardPayload).content;
  ok(guarded.indexOf("'\t=1+1") >= 0, '以 \\t 开头的题干导出前置单引号');
  ok(guarded.indexOf('"\'\r=cmd"') >= 0, '以 \\r 开头的题干导出前置单引号（并整体加引号）');
  ok(guarded.indexOf("'-5") < 0, '负数值不被加前缀（^\\-\\D 细化保持）');

  const guardedBack = (await QB.CsvImporter.parse({ text: guarded.replace(/^\uFEFF/, ''), fileName: 'guard.csv' })).questions;
  eq(guardedBack.length, 3, '防护后的 CSV 仍可完整导入 3 题');
  eq(guardedBack[0].question, "'\t=1+1", '导出再导入不丢内容：仅在开头多出防护单引号（与 = 开头既有行为一致）');
  eq(guardedBack[1].question, "'\r=cmd", 'CR 开头单元格同样只多出防护单引号');
  eq(guardedBack[2].question, '-5', '负数值往返保持 -5');
}

section('CSV 往返：合并解析文本（单列）');
const mergedBuilt = QB.Exporters.buildContent('csv', {
  kind: 'bank', bank: { name: '合并解析往返' },
  entries: [{ question: {
    type: 'judge', question: '合并解析往返题', answer: '正确',
    analysis: '解析正文\n【解题思路】思路正文\n【释义】释义正文'
  }, meta: {} }]
});
const mergedBack = (await QB.CsvImporter.parse({
  text: mergedBuilt.content.replace(/^\uFEFF/, ''), fileName: 'merged.csv'
})).questions[0];
eq(mergedBack.analysis, '解析正文\n【解题思路】思路正文\n【释义】释义正文', 'CSV 往返：合并解析文本原样保留');

/* ================= 5. Markdown 导出与往返 ================= */
section('Markdown 导出与往返');
const mdBuilt = QB.Exporters.buildContent('markdown', payload);
eq(mdBuilt.ext, 'md', 'MD ext');
ok(mdBuilt.content.indexOf('# 《导出单测库》题库') === 0, 'MD 以题库标题开头');
ok(mdBuilt.content.indexOf('## 6. [单选]') >= 0, 'MD 题目带序号与题型角标');
ok(mdBuilt.content.indexOf('- **B.** 80') >= 0, 'MD 选项为加粗字母列表');
ok(mdBuilt.content.indexOf('**答案：B**') >= 0, 'MD 含统一答案行');
const mdExportRt = (await QB.MdImporter.parse({ text: mdBuilt.content, fileName: 'rt.md' })).questions;
eq(mdExportRt.length, 6, 'MD 往返：仍 6 题');
eq(byType(mdExportRt).multi, 1, 'MD 往返：多选 1');
assertSelfConsistent(mdExportRt, 'MD 往返');
const catKept = mdExportRt.find((q) => q.question === 'HTTP 协议的默认端口是？');
eq(catKept.category, '网络', 'MD 往返：分类保留');
const metaMultiMd = mdExportRt.find((q) => q.question === '以下属于 JavaScript 基本类型的是？');
eq(metaMultiMd.difficulty, 4, 'MD 往返：难度保留（4）');
ok(metaMultiMd.tags.join('、') === '基础、高频考点', 'MD 往返：标签保留');
ok(mdBuilt.content.indexOf('难度：4') >= 0 && mdBuilt.content.indexOf('标签：基础') >= 0, 'MD 文本含难度/标签行');

/* ================= 6. TXT 导出 ================= */
section('TXT 导出');
const txtBuilt = QB.Exporters.buildContent('txt', payload);
eq(txtBuilt.ext, 'txt', 'TXT ext');
ok(txtBuilt.content.indexOf('《导出单测库》题库（共 6 题）') === 0, 'TXT 含标题与题数');
ok(txtBuilt.content.indexOf('B. 80') >= 0 && txtBuilt.content.indexOf('答案：B') >= 0, 'TXT 含选项与答案');
ok(txtBuilt.content.indexOf('空1=def') >= 0, 'TXT 填空逐空答案');

/* ================= 7. 错题导出 ================= */
section('错题导出');
await QB.WrongBook.add(bank.id, FIXTURES[1]); // 单选题，错 1 次
await QB.WrongBook.add(bank.id, FIXTURES[1]); // 累计 wrongCount=2
await QB.WrongBook.add(bank.id, FIXTURES[2]); // 多选题，错 1 次
const wrongPayload = await QB.Exporters.collect('wrong', bank);
eq(wrongPayload.entries.length, 2, '错题收集 2 条');
const wSingle = wrongPayload.entries.find((e) => e.question.type === 'single');
eq(wSingle.meta.wrongCount, 2, '单选题 wrongCount=2');
const wrongCsv = QB.Exporters.buildContent('csv', wrongPayload).content;
const wrongHeader = wrongCsv.split(/\r\n/)[0].replace(/^\uFEFF/, '').split(',');
eq(wrongHeader[wrongHeader.length - 1], '错误次数', '错题 CSV 末列「错误次数」');
ok(wrongCsv.split(/\r\n/).some((l) => /,2$/.test(l.replace(/^\uFEFF/, ''))), '错题 CSV 含 wrongCount=2 行');
const wrongJson = JSON.parse(QB.Exporters.buildContent('json', wrongPayload).content);
eq(wrongJson.kind, 'wrong', '错题 JSON kind=wrong');
eq(wrongJson.questions.find((q) => q.type === 'single').wrongCount, 2, '错题 JSON 附带 wrongCount');
const wrongMd = QB.Exporters.buildContent('markdown', wrongPayload).content;
ok(wrongMd.indexOf('错题本') >= 0 && wrongMd.indexOf('错误次数：2') >= 0, '错题 MD 含对象名与错误次数');
const wrongRt = (await QB.MdImporter.parse({ text: wrongMd, fileName: 'w.md' })).questions;
eq(wrongRt.length, 2, '错题 MD 往返仍 2 题');

/* ================= 8. 收藏夹收集器（UI 预留） ================= */
section('收藏夹导出收集器');
const favPayload = await QB.Exporters.collect('favorites', bank);
eq(favPayload.entries.length, 0, '无收藏时为 0 条');
await QB.Favorites.toggle(bank.id, FIXTURES[0]);
const favPayload2 = await QB.Exporters.collect('favorites', bank);
eq(favPayload2.entries.length, 1, '收藏后收集 1 条');
eq(favPayload2.entries[0].question.type, 'judge', '收藏题目类型正确');

/* ================= 9. 乱序不影响导出（库存原序） ================= */
section('选项乱序与导出隔离');
const shuffled = QB.shuffleOptions(FIXTURES[1], 123); // 派生克隆
ok(shuffled !== FIXTURES[1] && shuffled.answer !== FIXTURES[1].answer || shuffled.options.some((o, i) => o.text !== FIXTURES[1].options[i].text), '乱序确实产生了不同排列（或答案映射变化）');
const freshPayload = await QB.Exporters.collect('bank', bank);
const exportedSingle = freshPayload.entries.find((e) => e.question.question === FIXTURES[1].question).question;
eq(exportedSingle.options.map((o) => o.text).join('|'), FIXTURES[1].options.map((o) => o.text).join('|'), '导出题目保持库内原序');
eq(exportedSingle.answer, FIXTURES[1].answer, '导出答案保持库内原值');

/* ================= 9.2 材料题导出（M2） ================= */
section('材料题导出（MD/DOCX/TXT/CSV/XLSX 分流）');
const matQ = QB.Adapters.toStandard({
  type: 'material', material: '共享材料正文', question: '材料引导语',
  category: '会计基础', difficulty: 3, tags: ['综合题'],
  children: [
    { type: 'single', question: '小问一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'B', score: 25 },
    { type: 'judge', question: '小问二', answer: '正确' }
  ]
}).question;
const matPayload = { kind: 'bank', bank: { name: '材料单测库' }, entries: [{ question: matQ, meta: {} }] };
// 行式三格式
const matMd = QB.Exporters.buildContent('markdown', matPayload).content;
ok(matMd.indexOf('## 1. [材料题] 材料引导语') >= 0, '材料 MD：权威引导行');
ok(matMd.indexOf('材料：共享材料正文') >= 0, '材料 MD：材料行');
ok(matMd.indexOf('(1). [单选]') >= 0 && matMd.indexOf('(2). [判断]') >= 0, '材料 MD：两个小问行');
ok(matMd.indexOf('分值：25') >= 0, '材料 MD：小问分值行（M4）');
ok(matMd.indexOf('> 分类：会计基础') >= 0, '材料 MD：父题分类在小问前');
ok(matMd.indexOf('**答案：**') < 0, '材料 MD：不输出父题空答案行');
const matDocLines = QB.Exporters._toDocLines(matPayload);
ok(matDocLines.some((l) => l === '1. [材料题] 材料引导语'), '材料 DOCX：引导段');
ok(matDocLines.some((l) => l === '(1). [单选] 小问一'), '材料 DOCX：小问段');
ok(matDocLines.some((l) => l === '分值：25'), '材料 DOCX：小问分值段（M4）');
ok(!matDocLines.some((l) => l === '答案：'), '材料 DOCX：无父题空答案段');
const matTxt = QB.Exporters.buildContent('txt', matPayload).content;
ok(matTxt.indexOf('═══ 1. [材料题]') >= 0 && matTxt.indexOf('材料：共享材料正文') >= 0, '材料 TXT：横幅与材料正文');
ok(matTxt.indexOf('分值：25') >= 0, '材料 TXT：小问分值行（M4）');
// 表格：条件表头 + 多行块
const matTable = QB.Exporters._toTable(matPayload);
eq(matTable[0].length, 37, '材料表格：37 列（材料/小问 + 26 选项 + 小问分值，Q-M14）');
eq(matTable[0][36], '小问分值', '材料表格：最后一列为小问分值');
eq(matTable[2][36], '25', '材料表格：小问行分值列 25');
eq(matTable[1][36], '', '材料表格：块首行分值列留空');
eq(matTable.length, 4, '材料表格：表头 + 块首 + 2 小问行');
eq(matTable[1][1], '共享材料正文', '块首行材料列');
eq(matTable[2][2], '1', '小问行序号 1');
eq(matTable[2][30], 'B', '小问行答案列 B（shift=2，答案列 30）');
const matCsv = QB.Exporters.buildContent('csv', matPayload).content;
const matCsvRt = await QB.CsvImporter.parse({ text: matCsv, fileName: 'm.csv' });
eq(matCsvRt.questions.length, 1, '材料 CSV 往返：1 题');
eq(matCsvRt.questions[0].children[0].score, 25, '材料 CSV 往返：小问分值保留（M4）');
eq(QB.makeContentHash(matCsvRt.questions[0]), QB.makeContentHash(matQ), '材料 CSV 往返：hash 相等');
const matXlsxRt = await QB.XlsxImporter.parse({
  arrayBuffer: QB.Exporters.buildContent('xlsx', matPayload).content, fileName: 'm.xlsx'
});
eq(matXlsxRt.questions[0].children[0].score, 25, '材料 XLSX 往返：小问分值保留（M4）');
eq(QB.makeContentHash(matXlsxRt.questions[0]), QB.makeContentHash(matQ), '材料 XLSX 往返：hash 相等');
const matMdRt = await QB.MdImporter.parse({ text: matMd, fileName: 'm.md' });
eq(matMdRt.questions[0].children[0].score, 25, '材料 MD 往返：小问分值保留（M4）');
eq(QB.makeContentHash(matMdRt.questions[0]), QB.makeContentHash(matQ), '材料 MD 往返：hash 相等');
// JSON：材料题嵌套字段（material/children）无损——修复前 toPlain 未输出导致往返丢材料题
const matJson = QB.Exporters.buildContent('json', matPayload).content;
ok(matJson.indexOf('"material"') > 0 && matJson.indexOf('"children"') > 0, '材料 JSON：导出含 material/children 字段');
const matJsonRt = await QB.JsonImporter.parse({ text: matJson, fileName: 'm.json' });
eq(matJsonRt.questions.length, 1, '材料 JSON 往返：1 题');
eq(matJsonRt.questions[0].type, 'material', '材料 JSON 往返：仍为材料题');
eq(matJsonRt.questions[0].children.length, 2, '材料 JSON 往返：2 个小问');
eq(matJsonRt.questions[0].material, '共享材料正文', '材料 JSON 往返：共享材料保留');
eq(matJsonRt.questions[0].children[0].score, 25, '材料 JSON 往返：小问分值保留（M4）');
eq(QB.makeContentHash(matJsonRt.questions[0]), QB.makeContentHash(matQ), '材料 JSON 往返：hash 相等');
eq(QB.Exporters._toPlain(matQ, null).children[0].score, 25, '材料导出 toPlain：小问分值输出');
// 内容校验和（P4）：导出带 checksum，未修改导入通过；篡改后警告
ok(matJson.indexOf('"checksum"') >= 0, 'JSON 导出：含内容校验和');
eq(matJsonRt.meta.checksumOk, true, 'JSON 导入：校验和一致');
const tamperedText = matJson.replace('"小问一"', '"小问一改"');
const tampered = await QB.JsonImporter.parse({ text: tamperedText, fileName: 'tampered.json' });
eq(tampered.meta.checksumOk, false, 'JSON 导入：篡改后校验和不一致');
ok(tampered.warnings.some((w) => w.indexOf('校验和不一致') >= 0), 'JSON 导入：篡改后给出警告');

/* ================= 9.5 历史记录导出（非题集） ================= */
section('历史记录导出');
// historyAdd 为 unshift（新记录在前），先加练习、后加考试，使首条为考试
await QB.History.add({
  bankId: bank.id, bankName: '导出单测库', mode: 'practice',
  total: 10, correct: 8, wrong: 2, partial: 0, score: 80, accuracy: 80, durationMs: 0
});
await QB.History.add({
  bankId: bank.id, bankName: '导出单测库', mode: 'exam',
  total: 20, correct: 15, wrong: 4, partial: 1, score: 155, accuracy: 75,
  byType: { indefinite: { correct: 0, total: 1 } }, durationMs: 12 * 60 * 1000 + 30 * 1000, focusLeaves: 2
});
const histPayload = await QB.Exporters.collect('history', bank);
eq(histPayload.entries.length, 2, '历史收集 2 条');
eq(histPayload.kind, 'history', 'payload.kind = history');
ok(!!histPayload.entries[0].record && !histPayload.entries[0].question, '历史载荷条目为 {record} 而非题集结构');
eq(QB.Exporters.KINDS.history.unit, '条', 'history 单位为「条」');
ok(JSON.stringify(QB.Exporters.KINDS.history.formats) === '["json","csv","xlsx","txt"]', 'history 仅开放 json/csv/xlsx/txt');
{
  const table = QB.Exporters._historyToTable(histPayload);
  eq(table.length, 3, '历史表格：表头 + 2 行');
  eq(table[0].length, 11, '历史表格 11 列');
  eq(table[0][6], '半对', '历史表头含「半对」列');
  eq(table[0][10], '切出次数', '历史表头末列「切出次数」');
  // unshift 新记录在前：第一条为考试
  eq(table[1][2], '考试', '考试记录模式文案');
  eq(table[1][6], 1, '考试行半对=1');
  eq(table[1][9], '12.5', '用时 12 分 30 秒 = 12.5 分钟（1 位小数）');
  eq(table[1][10], 2, '考试行切出次数=2');
  eq(table[2][2], '练习', '练习记录模式文案');
  eq(table[2][10], '', '练习行不计切出次数（空）');
  eq(table[2][9], '', '无用时时长留空');
}
{
  const j = JSON.parse(QB.Exporters.buildContent('json', histPayload).content);
  eq(j.kind, 'history', '历史 JSON kind=history');
  eq(j.records.length, 2, '历史 JSON 含 2 条 records');
  ok(j.questions === undefined, '历史 JSON 不含 questions 题集字段');
  eq(j.records[0].partial, 1, '历史 JSON 保留 partial');
  eq(j.records[0].focusLeaves, 2, '历史 JSON 保留 focusLeaves');
}
{
  const csv = QB.Exporters.buildContent('csv', histPayload).content;
  ok(csv.charCodeAt(0) === 0xFEFF, '历史 CSV 带 BOM');
  const lines = csv.split(/\r\n/).filter((l) => l.length);
  eq(lines.length, 3, '历史 CSV 表头 + 2 行');
  ok(lines[0].indexOf('半对') >= 0 && lines[0].indexOf('切出次数') >= 0, '历史 CSV 表头含半对/切出次数');
  ok(lines.some((l) => l.indexOf('导出单测库') >= 0 && l.indexOf('考试') >= 0), '历史 CSV 含考试记录行');
}
ok(QB.Exporters.buildContent('xlsx', histPayload).content instanceof ArrayBuffer, '历史 XLSX 构建为 ArrayBuffer');
{
  const txt = QB.Exporters.buildContent('txt', histPayload).content;
  ok(txt.indexOf('历史记录（共 2 条）') >= 0, '历史 TXT 含条数标题');
  ok(/\[.+\] 考试 · 导出单测库/.test(txt), '历史 TXT 含考试行');
  ok(txt.indexOf('半对 1') >= 0 && txt.indexOf('切出 2 次') >= 0, '历史 TXT 含半对与切出信息');
  ok(txt.indexOf('练习 · 导出单测库') >= 0, '历史 TXT 含练习行');
}
throws(() => QB.Exporters.buildContent('markdown', histPayload), '历史不支持 markdown（明确抛错）');
throws(() => QB.Exporters.buildContent('docx', histPayload), '历史不支持 docx（明确抛错）');
await throwsAsync(() => QB.Exporters.buildAsync('qbk', histPayload), '历史不支持 qbk（异步构建明确拒绝）');

/* ================= 9.1 只读分享页（自包含 HTML） ================= */
section('只读分享页：自包含 HTML + 图片内嵌 + 安全转义');
{
  const sharePayload = {
    kind: 'bank', bank: { name: '分享题库', description: '用于只读分享' },
    entries: [
      { question: { type: 'single', question: '1+1=？', options: [{ letter: 'A', text: '2' }, { letter: 'B', text: '3' }], answer: 'A', analysis: '基础算术' }, meta: {} },
      { question: { type: 'essay', question: '简述题意', reference_answer: '参考答案文本', analysis: '' }, meta: {} }
    ]
  };
  const built = await QB.Exporters.buildAsync('html', sharePayload);
  ok(String(built.content).indexOf('<!doctype html>') === 0, '输出为完整 HTML 文档');
  ok(built.content.indexOf('<meta charset="utf-8" />') >= 0, '声明 UTF-8');
  ok(built.content.indexOf('分享题库') >= 0 && built.content.indexOf('用于只读分享') >= 0, '标题与描述已渲染');
  ok(built.content.indexOf('答案：</span><span class="value">A') >= 0, '单选答案渲染');
  ok(built.content.indexOf('参考答案：') >= 0 && built.content.indexOf('参考答案文本') >= 0, '简答参考答案渲染');
  ok(built.content.indexOf('基础算术') >= 0, '解析渲染');
  eq(built.ext, 'html', '扩展名 html');
  eq(built.mime, 'text/html;charset=utf-8', 'MIME 为 HTML UTF-8');
  eq(built.assetCount, 0, '无图片资产');
  eq(built.missing, 0, '无缺失图片');
  ok(built.content.indexOf('<script>') < 0, '页面不含任何脚本');

  // XSS：题干里的标签必须被转义
  const xss = QB.SharePage.buildHTML({
    kind: 'bank', bank: { name: 'XSS' },
    entries: [{ question: { type: 'judge', question: '<script>alert(1)</script>', answer: '正确' } }]
  }, new Map());
  ok(xss.content.indexOf('&lt;script&gt;alert(1)&lt;/script&gt;') >= 0, '题干 HTML 被转义');
  ok(xss.content.indexOf('<script>alert(1)</script>') < 0, '不产生可执行脚本');

  // 缺图：降级为占位文本并计入 missing
  const imgQ = { type: 'single', question: '看图 ![示意图](asset:as12345678-9)', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' };
  const miss = QB.SharePage.buildHTML({ kind: 'bank', bank: { name: '缺图' }, entries: [{ question: imgQ }] }, new Map());
  eq(miss.missing, 1, '缺失 1 张图片');
  ok(miss.content.indexOf('rt-img-missing') >= 0 && miss.content.indexOf('[示意图]') >= 0, '缺图降级为占位文字');

  // 有图：内嵌 data URL
  const assetMap = new Map([['as12345678-9', { bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), mime: 'image/png' }]]);
  const withImg = QB.SharePage.buildHTML({ kind: 'bank', bank: { name: '带图' }, entries: [{ question: imgQ }] }, assetMap);
  eq(withImg.missing, 0, '有资产时不报缺失');
  ok(withImg.content.indexOf('data:image/png;base64,') >= 0, '图片内嵌为 data URL');
  ok(withImg.content.indexOf('data-asset') < 0, '输出中不再保留 data-asset 占位');
  eq(withImg.assetCount, 1, 'assetCount=1');

  // Q-L14：data URL 的 MIME 白名单（非图片/字体声明不原样拼进 data: URL）
  const evilMap = new Map([['as12345678-9', { bytes: new Uint8Array([60, 115, 99, 114, 105, 112, 116, 62]), mime: 'text/html' }]]);
  const evil = QB.SharePage.buildHTML({ kind: 'bank', bank: { name: 'mime' }, entries: [{ question: imgQ }] }, evilMap);
  ok(evil.content.indexOf('data:text/html') < 0, 'Q-L14-a text/html 不被拼进 data URL');
  ok(evil.content.indexOf('data:application/octet-stream;base64,') >= 0, 'Q-L14-a 白名单外降级为 octet-stream');
  const svgMap = new Map([['as12345678-9', { bytes: new Uint8Array([60, 115, 118, 103, 62]), mime: 'image/svg+xml' }]]);
  const svg = QB.SharePage.buildHTML({ kind: 'bank', bank: { name: 'svg' }, entries: [{ question: imgQ }] }, svgMap);
  ok(svg.content.indexOf('data:image/svg+xml;base64,') >= 0, 'Q-L14-a 图片类 MIME 仍在白名单内');

  // 材料题：共享材料 + 子问题答案
  const mat = QB.SharePage.buildHTML({
    kind: 'bank', bank: { name: '材料' },
    entries: [{
      question: {
        type: 'material', material: '共享材料文本', question: '总题干',
        children: [
          { type: 'single', question: '小问1', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
          { type: 'judge', question: '小问2', answer: '正确' }
        ]
      }
    }]
  }, new Map());
  ok(mat.content.indexOf('共享材料文本') >= 0 && mat.content.indexOf('小问1') >= 0 && mat.content.indexOf('小问2') >= 0, '材料题父子结构渲染');
  ok(mat.content.indexOf('>（1）<') >= 0 && mat.content.indexOf('>（2）<') >= 0, '子问题编号渲染');

  await throwsAsync(() => QB.Exporters.buildAsync('html', histPayload), '历史记录不支持分享页（明确拒绝）');
  eq(QB.Exporters.FORMATS.find((f) => f.id === 'html').kinds.join(','), 'bank,wrong,favorites', 'HTML 仅对题集类 kind 开放');
}

/* ================= 10. 注册表与异常输入 ================= */
section('注册表与异常');
eq(QB.Exporters.FORMATS.length, 8, '注册格式数 = 8（qbk/json/csv/xlsx/docx/markdown/txt/html）');
eq(QB.Exporters.KINDS.bank.label, '题库', 'KINDS.bank 存在');
eq(Object.keys(QB.Exporters.KINDS).length, 4, '已注册对象数 = 4（bank/wrong/favorites/history）');
await throwsAsync(() => QB.Exporters.collect('cards', bank), '未注册 kind（cards）抛错');
ok(QB.Exporters.buildContent('xlsx', payload).content instanceof ArrayBuffer, 'xlsx 已注册（二进制往返详见 office-export.test）');
throws(() => QB.Exporters.buildContent('pdf', payload), '未注册格式（pdf）抛错');

/* ================= 11. export 按需包依赖完整（缺陷②回归） ================= */
section('export 按需包依赖完整');
{
  // 直接执行 loader.js（无 DOM 依赖）取其唯一事实源 BUNDLES，避免复制一份清单
  const loaderSrc = fs.readFileSync(path.join(QB_DIR, 'js/modules/loader.js'), 'utf8');
  const sandbox = { QB: {} };
  new Function('window', 'globalThis', loaderSrc)(sandbox, sandbox);
  const bundle = (sandbox.QB.BUNDLES && sandbox.QB.BUNDLES.export) || [];
  const at = (part) => bundle.findIndex((f) => String(f).indexOf(part) >= 0);
  const dsv = at('/format/dsv/src/vendor/dsv.js');
  const xlsx = at('/format/xlsx-read/src/vendor/xlsx-write.js');
  const xlsxCore = at('/format/xlsx-read/src/core.js');
  const office = at('js/modules/office-writer.js');
  const exporter = at('js/modules/exporter.js');
  ok(dsv >= 0,
    'export 包含 DSV 格式化器（红：旧包缺 dsv.js，首次 CSV 导出 ReferenceError）',
    '（实测下标 ' + dsv + '）');
  ok(xlsx >= 0 && xlsxCore < 0,
    'export 只装 XLSX 写侧 vendor，不装读侧 core（读侧 createXlsxReader 仅 import 包使用）',
    '（实测下标 xlsx=' + xlsx + ' core=' + xlsxCore + '）');
  ok(dsv >= 0 && dsv < exporter && xlsx >= 0 && xlsx < office,
    'DSV/XLSX 注入顺序先于使用者（exporter / office-writer）',
    '（实测 dsv=' + dsv + ' xlsx=' + xlsx + ' office=' + office + ' exporter=' + exporter + '）');
}

/* ================= 汇总 ================= */
section('Q-M14 往返有损修复：顶层 score / 12 选项 / TXT 空N= 前缀');
{
  const q = {
    type: 'single', question: '十二选项题',
    options: 'ABCDEFGHIJKL'.split('').map((L) => ({ letter: L, text: '选项' + L })),
    answer: 'L', score: 12
  };
  const plain = QB.Exporters._toPlain(q);
  eq(plain.score, 12, '顶层 score 进入导出对象');
  const payload = { kind: 'bank', bank: { name: 'M14' }, entries: [{ question: q, meta: null }] };

  const json = QB.Exporters.buildContent('json', payload).content;
  const back = (await QB.JsonImporter.parse({ text: json, fileName: 'm14.json' })).questions;
  eq(back[0].score, 12, 'JSON 往返：顶层 score 保留');
  eq((back[0].options || []).length, 12, 'JSON 往返：12 个选项完整');

  const csv = QB.Exporters.buildContent('csv', payload).content;
  const csvBack = (await QB.CsvImporter.parse({ text: csv.replace(/^\uFEFF/, ''), fileName: 'm14.csv' })).questions;
  eq((csvBack[0].options || []).length, 12, 'CSV 往返：12 个选项不截断（旧实现只导 A–H）');
  eq(csvBack[0].options[11].text, '选项L', 'CSV 往返：第 12 个选项文本正确');

  const fill = { type: 'fill', question: '天空1____，空2____', blanks: [{ answer: '甲' }, { answer: '乙' }], answer: '甲；乙' };
  const txt = QB.Exporters.buildContent('txt', { kind: 'bank', bank: { name: 'M14' }, entries: [{ question: fill, meta: { wrongCount: 0 } }] }).content;
  const txtParsed = QB.LineParser.blocksToQuestions(QB.LineParser.parseLines(txt.split(/\r?\n/)));
  const bk = (txtParsed.questions[0].blanks) || [];
  eq(bk.map((b) => b.answer).join('|'), '甲|乙', 'TXT 往返：空N= 前缀不被当作答案本体');
}

/* ================= 12. Q-M17 分享默认仅题面 ================= */
section('Q-M17 分享默认仅题面：stripAnswers 纯函数');
{
  const orig = {
    type: 'material', question: '材料题父题干', material: '共享材料',
    answer: '父答案', analysis: '父解析', annotation: '父批注',
    children: [
      { type: 'fill', question: '小问 ____', blanks: [{ answer: '甲' }], answer: '甲', analysis: '小问解析', annotation: '子批注' },
      { type: 'single', question: '小问2', options: [{ letter: 'A', text: 'a' }], answer: 'A', analysis: '解析2' }
    ]
  };
  const snapshot = JSON.stringify(orig);
  const out = QB.Exporters._stripAnswers({ kind: 'bank', bank: { name: '仅题面' }, entries: [{ question: orig, meta: { wrongCount: 3 } }] });
  const q = out.entries[0].question;
  eq(JSON.stringify(orig), snapshot, 'stripAnswers 不修改原对象（本机数据完全不动）');
  ok(q !== orig, '返回新题目对象');
  eq(out.entries[0].meta.wrongCount, 3, 'meta 原样保留');
  ['answer', 'blanks', 'reference_answer', 'analysis', 'annotation'].forEach((k) =>
    ok(!(k in q), '顶层字段已剥离：' + k));
  ok(q.children.length === 2 && q.children.every((c) => !('answer' in c) && !('analysis' in c) && !('annotation' in c)),
    '材料题子问题递归剥离答案/解析/批注');
  eq(q.material, '共享材料', '材料正文保留');
  eq(q.children[1].options.length, 1, '子问题选项保留');
  const plain = QB.Exporters._toPlain(q);
  eq(plain.answer, '', '导出对象里答案为空串');
  ok(!('annotation' in plain), '导出对象不带 annotation 字段');
}

section('Q-M17 分享链路：默认仅题面 / 勾选包含答案 / 分发不受影响');
{
  // qbk 构建会读资产（内存驱动即可，避免依赖 IndexedDB）
  QB.Assets.useDriver(QB.Assets.memoryDriver());
  const shareBank = await QB.DB.banks.create({ name: 'Q-M17 分享库' });
  await QB.DB.questions.insertMany(shareBank.id, [
    { type: 'judge', question: '分享判断题', answer: '错误', analysis: '分享解析', annotation: '分享批注' },
    { type: 'material', question: '分享材料题', material: '材料正文', analysis: '父解析', children: [
      { type: 'single', question: '小问A', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'B', analysis: '小问解析' },
      { type: 'fill', question: '小问B ____', blanks: [{ answer: '乙空' }], answer: '乙空' }
    ] }
  ], { dedupe: false });

  const saved = QB.UIRenderer;
  const stub = (checked) => {
    const log = { modals: [] };
    QB.UIRenderer = {
      toast() {},
      closeModal() {},
      openModal(html, setup) {
        log.modals.push(String(html));
        const nodes = {};
        const node = (sel) => nodes[sel] || (nodes[sel] = { value: '', checked: false, textContent: '', onclick: null, focus() {}, select() {} });
        node('#pkg-version').value = '1.0.0';
        node('#pkg-with-answers').checked = checked;
        setup({ querySelector: node, querySelectorAll: () => [] });
        const okBtn = nodes['[data-action="modal-ok"]'];
        if (okBtn && okBtn.onclick) okBtn.onclick();
      },
      confirmDialog() { return Promise.resolve(true); }
    };
    return log;
  };
  const run = async (checked) => {
    const log = stub(checked);
    try {
      return { res: await QB.Exporters.shareFlow({ bank: shareBank }), log };
    } finally {
      if (saved) QB.UIRenderer = saved; else delete QB.UIRenderer;
    }
  };
  const face = await run(false);
  eq(face.res.withAnswers, false, '默认分享 withAnswers=false');
  ok(face.log.modals.join('').indexOf('仅题面') >= 0, '分享结果弹窗注明「仅题面」');
  const faceQs = (await QB.QbkImporter.parse({ arrayBuffer: QB.ShareLink.decode(face.res.code) })).questions;
  const faceJudge = faceQs.find((x) => x.type === 'judge');
  eq(faceJudge.answer || '', '', '默认分享：判断题答案被剥离');
  eq(faceJudge.analysis || '', '', '默认分享：解析被剥离');
  ok(!faceJudge.annotation, '默认分享：批注被剥离');
  const faceMat = faceQs.find((x) => x.type === 'material');
  eq((faceMat.children || []).length, 2, '默认分享：材料题子问题数量不变');
  ok((faceMat.children || []).every((c) => !c.answer && !(c.blanks || []).some((b) => b.answer)),
    '默认分享：子问题答案一并剥离');

  const full = await run(true);
  eq(full.res.withAnswers, true, '勾选「包含答案」后 withAnswers=true');
  const fullQs = (await QB.QbkImporter.parse({ arrayBuffer: QB.ShareLink.decode(full.res.code) })).questions;
  const fullJudge = fullQs.find((x) => x.type === 'judge');
  eq(fullJudge.answer, '错误', '勾选后答案保留');
  eq(fullJudge.analysis, '分享解析', '勾选后解析保留');
  ok(JSON.stringify(fullJudge.annotation || '').indexOf('分享批注') >= 0, '勾选后批注保留');

  const dist = await QB.Exporters.buildAsync('qbk', await QB.Exporters.collect('bank', shareBank), { distribute: true, version: '1.0.0' });
  const distQs = (await QB.QbkImporter.parse({ arrayBuffer: dist.content })).questions;
  eq(distQs.find((x) => x.type === 'judge').answer, '错误', '分发题包/普通导出仍带答案（不受分享默认影响）');
}

/* ================= 13. M14 填空分隔符导出前提示 ================= */
section('M14 填空分隔符：计数纯函数');
{
  const mk = (answer) => ({ type: 'fill', question: '空 ____ 与 ____', blanks: [{ answer: answer }, { answer: '乙' }] });
  eq(QB.Exporters._fillSeparatorCount({ entries: [{ question: mk('甲；乙') }] }), 1, '全角分号计入');
  eq(QB.Exporters._fillSeparatorCount({ entries: [{ question: mk('甲|乙') }] }), 1, '竖线计入');
  eq(QB.Exporters._fillSeparatorCount({ entries: [{ question: mk('甲') }] }), 0, '无分隔符不计');
  eq(QB.Exporters._fillSeparatorCount({ entries: [{ question: { type: 'material', children: [mk('甲、乙')] } }] }), 1, '材料题子问题递归计数');
  eq(QB.Exporters._fillSeparatorCount({ entries: [{ question: { type: 'fill', answer: '甲;乙' } }] }), 1, '无 blanks 时回退 answer');
}

section('M14 填空分隔符：导出前提示（只提示，不改格式）');
{
  const sepBank = await QB.DB.banks.create({ name: 'M14 分隔符库' });
  await QB.DB.questions.insertMany(sepBank.id, [
    { type: 'fill', question: '空 ____ 与 ____', blanks: [{ answer: '甲；乙' }, { answer: '乙' }], answer: '甲；乙；乙' }
  ], { dedupe: false });

  const g = globalThis;
  const savedDoc = g.document;
  const savedCreate = g.URL.createObjectURL;
  const savedRevoke = g.URL.revokeObjectURL;
  const savedUI = QB.UIRenderer;
  const toasts = [];
  g.document = { createElement: () => ({ click() {}, set href(v) {}, set download(v) {} }), body: { appendChild() {}, removeChild() {} } };
  g.URL.createObjectURL = () => 'blob:qf-test';
  g.URL.revokeObjectURL = () => {};
  const runFlow = async (format) => {
    toasts.length = 0;
    QB.UIRenderer = {
      toast(msg) { toasts.push(String(msg)); },
      closeModal() {},
      openModal(html, setup) {
        const nodes = {};
        const node = (sel) => nodes[sel] || (nodes[sel] = { value: '', checked: false, onclick: null });
        node('input[name="exp-fmt"]:checked').value = format;
        setup({ querySelector: node, querySelectorAll: () => [] });
        const okBtn = nodes['[data-action="modal-ok"]'];
        if (okBtn && okBtn.onclick) okBtn.onclick();
      },
      confirmDialog() { return Promise.resolve(true); }
    };
    return QB.Exporters.openFlow({ kind: 'bank', bank: sepBank });
  };
  try {
    await runFlow('txt');
    ok(toasts.some((t) => t.indexOf('填空题答案含') >= 0), 'TXT 导出前提示分隔符歧义');
    eq(toasts.filter((t) => t.indexOf('填空题答案含') >= 0).length, 1, '提示只出现一次');
    await runFlow('json');
    ok(!toasts.some((t) => t.indexOf('填空题答案含') >= 0), 'JSON 导出不提示（blanks 结构化保留，无往返歧义）');
  } finally {
    if (savedDoc === undefined) delete g.document; else g.document = savedDoc;
    if (savedCreate === undefined) delete g.URL.createObjectURL; else g.URL.createObjectURL = savedCreate;
    if (savedRevoke === undefined) delete g.URL.revokeObjectURL; else g.URL.revokeObjectURL = savedRevoke;
    if (savedUI) QB.UIRenderer = savedUI; else delete QB.UIRenderer;
  }
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  console.log('失败项:');
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('导出单元测试全部通过 ✅');
}