/**
 * 跨格式往返测试（导入器共用 toStandard 的回归网）
 *
 * 覆盖目标：同一批标准题（判断/单选/多选/填空/简答/材料带分值）经 6 种可导回格式
 *   json / csv / markdown / xlsx / docx / qbk
 * 导出 → QB.Importers.runImport（真实导入路径）→ 逐题 contentHash 与源题完全相等。
 * TXT 是打印稿（不是导入格式，注册表无 txt 行式解析器），不参与往返，仅断言其可导出。
 *
 * 运行：node scripts/import-roundtrip.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createMemoryIDB } from './lib/idb-memory.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');
const { QB } = await createHarness(QB_DIR, { indexedDB: createMemoryIDB() });

/* ---------------- 断言框架 ---------------- */
let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;

/* ---------------- 固定夹具（先经 toStandard 归一，作为“源题”） ---------------- */
const RAW = [
  { type: 'judge', question: '判断甲', answer: '正确', analysis: '解析甲', category: '基础', difficulty: 2, tags: ['t1'] },
  { type: 'single', question: '单选乙', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }, { letter: 'C', text: '丙' }], answer: 'B', analysis: '解析乙' },
  { type: 'multi', question: '多选丙', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }, { letter: 'C', text: '丙' }], answer: ['A', 'C'] },
  { type: 'fill', question: '填空 ____ 与 ____', answer: '甲；乙', blanks: [{ answer: '甲' }, { answer: '乙' }] },
  { type: 'essay', question: '简答丁', reference_answer: '要点一；要点二' },
  {
    type: 'material', material: '材料正文\n第二行', question: '材料总题干',
    children: [
      { type: 'judge', question: '小问一', answer: '正确', score: 5 },
      { type: 'single', question: '小问二', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' }
    ]
  }
];

const SRC = RAW.map((q) => QB.Adapters.toStandard(q).question);
const SRC_HASH = SRC.map((q) => QB.makeContentHash(q));
const payload = {
  kind: 'bank',
  bank: { name: '往返库', description: '', category: '' },
  entries: SRC.map((q) => ({ question: q, meta: {} }))
};

/** 同一源载荷 → 指定格式 → 真实导入 → 断言逐题 contentHash 相等 */
async function roundtrip(label, file) {
  const res = await QB.Importers.runImport(file);
  const list = res.questions || [];
  eq(list.length, SRC.length, label + '：题数 ' + SRC.length);
  eq(res.warnings.length, 0, label + '：无导入警告');
  list.forEach((q, i) => {
    eq(QB.makeContentHash(q), SRC_HASH[i], label + '：第 ' + (i + 1) + ' 题 contentHash 与源题一致');
  });
  return list;
}

try {
  section('JSON / CSV / Markdown / XLSX / DOCX / QBK 六格式往返');
  {
    const json = QB.Exporters.buildContent('json', payload).content;
    await roundtrip('json', { name: 'roundtrip.json', text: json });

    const csv = QB.Exporters.buildContent('csv', payload).content;
    await roundtrip('csv', { name: 'roundtrip.csv', text: csv });

    const md = QB.Exporters.buildContent('markdown', payload).content;
    await roundtrip('markdown', { name: 'roundtrip.md', text: md });

    const xlsx = QB.Exporters.buildContent('xlsx', payload).content;
    await roundtrip('xlsx', { name: 'roundtrip.xlsx', arrayBuffer: xlsx });

    const docx = QB.Exporters.buildContent('docx', payload).content;
    await roundtrip('docx', { name: 'roundtrip.docx', arrayBuffer: docx });

    const qbk = (await QB.Exporters.buildAsync('qbk', payload)).content;
    const qbkList = await roundtrip('qbk', { name: 'roundtrip.qbk', arrayBuffer: qbk });
    eq(qbkList[5].children[0].score, 5, 'qbk：材料题小问分值保留');
  }

  section('P0-05：题型标记只认「带括号」或「行首+分隔符」（H-06）');
  {
    // 负向：题干里出现「单选题/填空题/判断题」是普通词，必须逐字保留、不得被当题型剥掉
    const negLines = [
      '1. 下列关于单选题的评分规则，哪项正确？',
      'A. 只按选项数判定',
      'B. 还要看答案形态',
      '答案：B',
      '',
      '2. 填空题在大纲中的占比是多少？',
      'A. 10%',
      'B. 20%',
      '答案：A',
      '',
      '3. 关于判断题的判定标准，下列说法正确的是？',
      'A. 见解析',
      'B. 见附录',
      '答案：A'
    ];
    const neg = QB.LineParser.blocksToQuestions(QB.LineParser.parseLines(negLines));
    eq(neg.questions[0].question, '下列关于单选题的评分规则，哪项正确？', '负向①：「单选题」普通词不被剥离');
    eq(neg.questions[1].question, '填空题在大纲中的占比是多少？', '负向②：「填空题」普通词不被剥离');
    eq(neg.questions[2].question, '关于判断题的判定标准，下列说法正确的是？', '负向③：「判断题」普通词不被剥离');
    eq(neg.questions[0].type, 'single', '负向①：题型按选项形态判定为单选（未被词面误置）');
    eq(neg.questions[1].type, 'single', '负向②：题型按选项形态判定为单选');

    // 正向：两种合法标记仍要被识别并剥离
    const posLines = [
      '1. [单选题] 1+1 等于几？',
      'A. 1',
      'B. 2',
      '答案：B',
      '',
      '2. 判断题：地球是圆的',
      '答案：正确',
      '',
      '3. （填空题）中国的首都是____',
      '答案：北京'
    ];
    const pos = QB.LineParser.blocksToQuestions(QB.LineParser.parseLines(posLines));
    eq(pos.questions[0].type, 'single', '正向①：[单选题] 识别为单选');
    eq(pos.questions[0].question, '1+1 等于几？', '正向①：括号标记被剥离');
    eq(pos.questions[1].type, 'judge', '正向②：「判断题：」行首标记识别为判断');
    eq(pos.questions[1].question, '地球是圆的', '正向②：行首标记被剥离');
    eq(pos.questions[2].type, 'fill', '正向③：（填空题）识别为填空');
    eq(pos.questions[2].question, '中国的首都是____', '正向③：括号标记被剥离');

    // 端到端：MD / DOCX 走真实导入器，TXT 走文本嗅探（CSV/Quizlet）路径
    const trickyStd = QB.Adapters.toStandard({
      type: 'single',
      question: '下列关于单选题的评分规则，哪项正确？',
      options: [{ letter: 'A', text: '只按选项数判定' }, { letter: 'B', text: '还要看答案形态' }],
      answer: 'B'
    }).question;
    const trickyQ = trickyStd.question;
    const tricky = {
      kind: 'bank',
      bank: { name: 'P0-05 库', description: '', category: '' },
      entries: [{ question: trickyStd, meta: {} }]
    };
    const mdText = QB.Exporters.buildContent('markdown', tricky).content;
    const mdRes = await QB.Importers.runImport({ name: 'p005.md', text: mdText });
    eq(mdRes.questions[0].question, trickyQ, 'MD 端到端：题干逐字保留');
    const docxBuf = QB.Exporters.buildContent('docx', tricky).content;
    const docxRes = await QB.Importers.runImport({ name: 'p005.docx', arrayBuffer: docxBuf });
    eq(docxRes.questions[0].question, trickyQ, 'DOCX 端到端：题干逐字保留');
    const txtRes = await QB.Importers.runImport({
      name: 'p005.txt',
      text: '关于判断题的判定标准，下列说法正确的是？\t正确答案见解析\n'
    });
    ok(txtRes.questions[0].question.indexOf('关于判断题的判定标准') === 0,
      'TXT 端到端：「判断题」作为题干内容保留（' + txtRes.questions[0].question + '）');
  }

  section('TXT 为打印稿：可导出、不参与往返');
  {
    const txt = QB.Exporters.buildContent('txt', payload).content;
    ok(txt.indexOf('填空 ____ 与 ____') >= 0, 'TXT：题干可读');
    ok(txt.indexOf('答案：要点一；要点二') >= 0, 'TXT：简答题答案行可读');
  }

  /* ---- P2-08：导入器健壮性（L-15 / L-16 / L-17 / L-18） ---- */
  section('P2-08（L-16）CSV 引号与分隔符：引号只在字段开头生效，探测跳过引号内容');
  {
    // 未加引号字段中间的双引号是普通字符（此前会把后面的逗号一起吞掉）
    eq(JSON.stringify(QB.CsvImporter.parseRows('他说"你好",B', ',')), '[["他说\\"你好\\"","B"]]',
      '引号在字段中间：不进入引号态，逗号仍分隔');
    // 引号内换行/双写转义保持原语义
    eq(JSON.stringify(QB.CsvImporter.parseRows('"a\nb",c', ',')), '[["a\\nb","c"]]', '引号内换行仍归同一字段');
    eq(JSON.stringify(QB.CsvImporter.parseRows('"a""b",c', ',')), '[["a\\"b","c"]]', '双写引号还原为一个引号');
    // 裸 \r（旧 Mac 行尾）也当换行
    eq(QB.CsvImporter.parseRows('a,b\rc,d', ',').length, 2, '裸 CR 行尾按换行处理（此前多行粘连）');
    eq(QB.CsvImporter.parseRows('a,b\r\nc,d', ',').length, 2, 'CRLF 不产生空行');
    // 分隔符探测：引号内的逗号不参与计数
    eq(QB.CsvImporter.detectDelimiter('"甲,乙"\tB\tC'), '\t', 'TSV：表头引号内的逗号不再把分隔符判成逗号');
    eq(QB.CsvImporter.detectDelimiter('题号;题目;答案'), ';', '分号表仍识别为分号');
    eq(QB.CsvImporter.detectDelimiter('题号,题目,答案'), ',', '逗号表仍识别为逗号');
  }

  section('P2-08（L-17）难度识别：中文分支不吃数字，易/难 只认整串');
  {
    const D = QB.Adapters.normalizeDifficulty;
    eq(D('第10档'), 0, '「第10档」不再被数字正则读成 1');
    eq(D('交易'), 0, '「交易」不被「易」兜底读成 2');
    eq(D('不易'), 0, '「不易」不被兜底读成 2');
    eq(D('易'), 2, '整串「易」→ 2');
    eq(D('难'), 4, '整串「难」→ 4');
    eq(D('较难'), 4, '「较难」→ 4');
    eq(D('简单'), 2, '「简单」→ 2');
    eq(D('2级'), 2, '「2级」→ 2（整串数字带单位仍采信）');
    eq(D('10'), 5, '「10」按越界钳制为 5（文档口径不变）');
    eq(D(9), 5, '数字 9 仍钳制为 5');
  }

  section('P2-08（L-18）材料题小问 >10：导入判为致命错误（不再只警告）');
  {
    const many = {
      type: 'material', material: '材料', question: '题干',
      children: Array.from({ length: 11 }, (_, i) => ({
        type: 'judge', question: '小问' + (i + 1), answer: '正确'
      }))
    };
    const v = QB.Adapters.validateQuestions([many]);
    eq(v.errors.length, 1, '11 个小问：errors 有 1 条（整包拒绝）');
    ok(v.errors[0].indexOf('最多 10 个') >= 0, '错误文案说明上限（实测：' + v.errors[0] + '）');
    const okKids = Object.assign({}, many, { children: many.children.slice(0, 10) });
    eq(QB.Adapters.validateQuestions([okKids]).errors.length, 0, '恰好 10 个小问：不判错');
  }

  section('P2-08（L-15）XLSX：非题目工作表跳过并留警告，不拖垮整包');
  {
    const buf = fs.readFileSync(path.join(QB_DIR, 'samples', '示例-多工作表.xlsx'));
    const ab = () => { const u = new Uint8Array(buf); return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); };
    const orig = QB.Adapters.tableToQuestions;
    try {
      // 注入「第一张表不是题目表」：只有它抛错，其余表照常
      let calls = 0;
      QB.Adapters.tableToQuestions = function (rows) {
        calls++;
        if (calls === 1) throw new Error('未找到「题目/题干」列，请检查表头');
        return orig(rows);
      };
      const res = await QB.XlsxImporter.parse({ arrayBuffer: ab(), fileName: 'edge.xlsx' });
      ok(res.questions.length >= 1, '坏表被跳过后，其余工作表仍然导入（实测 ' + res.questions.length + ' 题）');
      ok(res.warnings.some((w) => w.indexOf('已跳过 1 个非题目工作表') >= 0), '警告写明跳过的工作表与原因');
      // 全部工作表都不是题目表 → 给出可读错误，而不是只抛「未找到题目列」
      QB.Adapters.tableToQuestions = function () { throw new Error('未找到「题目/题干」列，请检查表头'); };
      let msg = '';
      try { await QB.XlsxImporter.parse({ arrayBuffer: ab(), fileName: 'edge2.xlsx' }); }
      catch (e) { msg = (e && e.message) || ''; }
      ok(msg.indexOf('没有可识别的题目工作表') >= 0, '全部跳过时给出可读错误（实测：' + (msg || '未抛错') + '）');
    } finally {
      QB.Adapters.tableToQuestions = orig;
    }
  }

  section('P2-12（L-36）XLSX 列上限按列号判定：r="XFD1" 不再放大 16k 空串');
  {
    const sheetXml = (cells) => '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData><row r="1">' + cells + '</row></sheetData></worksheet>';
    // ① 远列单元格**有值** → 明确报错（旧实现静默把行撑成 16384 项）
    let err = null;
    try {
      QB.XlsxImporter.sheetToRows(sheetXml('<c r="A1" t="inlineStr"><is><t>题</t></is></c>'
        + '<c r="XFD1" t="inlineStr"><is><t>远</t></is></c>'), []);
    } catch (e) { err = e; }
    ok(!!err && /列号超过上限/.test(err.message), '有值的远列单元格 → 报「列号超过上限」（实测：' + ((err && err.message) || '未抛错') + '）');
    ok(!!err && err.message.indexOf('XFD1') >= 0, '错误信息给出具体单元格引用（便于用户定位）');

    // ② 远列空单元格（只有格式、无值）→ 跳过，不报错也不撑大行
    const rows = QB.XlsxImporter.sheetToRows(sheetXml('<c r="A1" t="inlineStr"><is><t>题</t></is></c><c r="XFD1"/>'), []);
    eq(rows.length, 1, '仍解析出 1 行');
    eq(rows[0].length, 1, '行宽不被空白远列撑大（实测 ' + rows[0].length + '）');
    eq(rows[0][0], '题', '正常列内容不受影响');
  }

  /* ---------------- 汇总 ---------------- */
  console.log('\n========================================');
  console.log('跨格式往返断言: ' + (pass + failures.length) + '，通过: ' + pass + '，失败: ' + failures.length);
  if (failures.length) {
    console.log('失败项：');
    failures.forEach((f) => console.log('  - ' + f));
    process.exitCode = 1;
  }
} finally {
  /* 保持与其它套件一致的收尾：失败即非零退出 */
}
