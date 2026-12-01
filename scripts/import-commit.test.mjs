/**
 * C006 · 导入事务：容量预检 / 落盘回读 / 失败回滚 / 单一落库路径（Node，零依赖）
 *
 * 缺陷（P1-02，审计 AUDIT-JS-2026-11-05）：
 *   ① 导入前不预检容量——配额耗尽时写到一半才抛，前面分片已落盘；
 *   ② 失败后不回滚——库里留下「半个导入」，用户只看到 toast「写入失败」；
 *   ③ 成功 toast 早于落盘确认（IDB 写入异步入队，flush 未完成就报成功）；
 *   ④ 文件/粘贴/URL/拖拽四条入口各自实现，修复必须落在唯一落库路径。
 *
 * 本测试用 _harness 的配额替身（quotaChars 按字符计，QB.Quota 按字节计）复现：
 *   预检拒绝 → 0 次写；中途超配额 → 回滚到导入前；IDB flush 失败 → 回滚；
 *   正常导入 → 读回一致 + 去重生效。
 *
 * 运行：node scripts/import-commit.test.mjs
 * 说明：Node 无真实浏览器配额/隐私模式语义，只验证「拒绝/回滚/读回」逻辑；
 *       真机配额行为未验证（见 CHANGELOG 遗留）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createMemoryIDB } from './lib/idb-memory.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; }, deep: true });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
/** 极简 modal 替身：支持 querySelector/appendChild，并在 setup 后自动点「导入」 */
function makeModalUI() {
  const ui = {
    toasts: [], modals: [],
    renderImportChecksum() { return ''; },
    closeModal() { },
    toast(msg, kind) { ui.toasts.push({ msg: msg, kind: kind }); },
    openModal(html, setup) {
      ui.modals.push(html);
      const nodes = new Map();
      const node = (sel) => {
        if (!nodes.has(sel)) {
          nodes.set(sel, {
            onclick: null, checked: false,
            appendChild() { }, insertBefore() { }, setAttribute() { },
            parentNode: null
          });
        }
        return nodes.get(sel);
      };
      const modal = {
        querySelector(sel) { return node(sel); },
        appendChild() { }
      };
      if (setup) setup(modal);
      // 模拟用户在预览里点「导入」（合并模式）；拒绝/错误弹窗没有 ok 时不点
      const okBtn = nodes.get('[data-action="modal-ok"]');
      if (okBtn && typeof okBtn.onclick === 'function' && html.indexOf('导入预览') >= 0) {
        okBtn.onclick();
      }
    }
  };
  return ui;
}

/** 造一个导入结果（paste 形态） */
function makeResult(n, tag) {
  const questions = [];
  for (let i = 0; i < n; i++) {
    questions.push({
      type: 'single',
      question: tag + ' 题 ' + i + '？' + 'x'.repeat(20),
      options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }],
      answer: 'A'
    });
  }
  return { questions: questions, format: 'paste', warnings: [], stats: { byType: { single: n }, total: n }, meta: {} };
}

async function makeQB(opts) {
  const h = await createHarness(ROOT, opts || {});
  const ui = makeModalUI();
  // data-io 在加载时捕获 UI = QB.UIRenderer；先放替身再重放该模块，拿到可观测的 toast/弹窗
  h.window.QB.UIRenderer = ui;
  const code = fs.readFileSync(path.join(ROOT, 'js', 'modules', 'data-io.js'), 'utf8');
  new Function('window', 'globalThis', 'indexedDB', 'BroadcastChannel', code)(
    h.window, h.window, h.window.indexedDB, h.window.BroadcastChannel);
  h.QB.DB.init();
  const bank = await h.QB.DB.banks.create({ name: '导入事务测试库' });
  return { h: h, QB: h.QB, ui: ui, bank: bank, controls: h.controls };
}

/* ================= 1. 预检拒绝：0 次写 ================= */
const c1 = await makeQB({});
{
  section('预检拒绝（剩余空间不足）');
  const { QB, ui, bank, controls } = c1;
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  // 模拟 40KB 的小配额设备：QB.Quota 读 CONFIG，harness 配额按字符计（=0.5 字节）
  const LIMIT_BYTES = 40000;
  QB.CONFIG.STORAGE.QUOTA_BYTES = LIMIT_BYTES;
  controls.quota.chars = LIMIT_BYTES / 2;
  QB.Storage.forceSync();          // 先把建库的待写队列落盘，后面统计才干净
  controls.resetSets();
  const setsBefore = controls.sets;
  const res = await QB.DataIO.commitImport(bank, makeResult(600, '预检'), 'paste');
  ok(res === null, '剩余空间不足 → commitImport 返回 null');
  eq(controls.sets - setsBefore, 0, '预检拒绝时写入次数为 0（不写任何键）');
  ok(ui.modals.some((h) => h.indexOf('存储空间不足') >= 0), '拒绝原因可见：弹窗含「存储空间不足」');
  ok(!ui.modals.some((h) => h.indexOf('导入预览') >= 0), '预检拒绝发生在预览之前（未打开预览弹窗）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '题库题数不变');
  QB.CONFIG.STORAGE.QUOTA_BYTES = 5 * 1024 * 1024;
  controls.quota.chars = null;
}

/* ================= 2. 写入中途超配额 → 回滚 ================= */
{
  section('写入中途超配额（部分分片已写）');
  const { QB, ui, bank, controls } = c1;
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  const beforeChars = controls.usedChars();
  const raw = makeResult(500, '中途超限');
  const estimate = QB.Quota.estimateQuestions(raw.questions);
  // 预检按 5MB 上限 → 通过；真实写入按 harness 配额 → 只够约 1/3
  controls.quota.chars = Math.floor(beforeChars + estimate / 6);
  controls.resetSets();
  const setsBefore = controls.sets;
  const res = await QB.DataIO.commitImport(bank, raw, 'paste');
  ok(res === null, '中途超配额 → 返回 null（不谎报成功）');
  ok(ui.toasts.some((t) => t.msg.indexOf('已回滚') >= 0), '错误提示写明已回滚');
  ok(!ui.toasts.some((t) => t.msg.indexOf('导入完成') >= 0), '失败时没有「导入完成」toast');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '回滚后题数与导入前一致');
  eq(controls.usedChars(), beforeChars, '回滚后占用字符数回到导入前（未留残片）');
  ok(controls.sets - setsBefore > 1, '确实发生了多次写入（证明是中途失败而非预检拦截）');
  controls.quota.chars = null;
}

/* ================= 3. 正常导入 + 去重 ================= */
{
  section('正常导入（落盘回读一致）');
  const { QB, ui, bank, controls } = c1;
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  controls.quota.chars = null;
  const res = await QB.DataIO.commitImport(bank, makeResult(30, '正常'), 'paste');
  ok(!!res && res.inserted === 30, '新增 30 题（inserted=30）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before + 30, '回读题数 = 导入前 + 30');
  ok(ui.toasts.some((t) => t.msg.indexOf('导入完成') >= 0 && t.kind === 'ok'), '成功 toast 在落盘读回之后（含「导入完成」）');
  const again = await QB.DataIO.commitImport(bank, makeResult(30, '正常'), 'paste');
  ok(!!again && again.inserted === 0 && again.duplicates === 30, '重复导入全部按内容去重（新增 0 / 重复 30）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before + 30, '重复导入不改变题数');
}

/* ================= 4. 单一落库路径 ================= */
{
  section('四条入口共用 commitImport（禁止复制粘贴式落库）');
  const src = fs.readFileSync(path.join(ROOT, 'js', 'modules', 'data-io.js'), 'utf8');
  const insertCalls = (src.match(/\.insertMany\(/g) || []).length;
  eq(insertCalls, 1, 'data-io 里只有 1 处 insertMany 调用（唯一落库点）');
  ['importFile', 'importTextFlow', 'importUrlFlow', 'refreshUrlFlow'].forEach((fn) => {
    ok(new RegExp('function ' + fn + '\\b').test(src), '入口存在：' + fn);
  });
  const commitCalls = (src.match(/commitImport\s*\(/g) || []).length;
  ok(commitCalls >= 4, '至少 4 处调用 commitImport（实际 ' + commitCalls + '）');
}

/* ================= 5. IDB 落盘确认失败 → 回滚 ================= */
{
  section('IDB flush 失败 → 不报成功且回滚');
  // Q-M01 起 `readBack` 只认 `_isIdb()`：假 IDB（只 stub 判据、后端仍是 LS）会碰不到真后端。
  // 这里改用内存 IndexedDB 真接管 IDB 后端，再只把 flush 换成会抛错的替身。
  const c5 = await makeQB({ indexedDB: createMemoryIDB() });
  const { QB, ui, bank } = c5;
  await QB.Storage.initStore();
  await QB.Store.migrateToIdb(QB.Store.lsSource());
  QB.Storage.adoptStore({ mode: 'idb', records: await QB.Store.readAll(true) });
  await QB.Storage.ensureAll();
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  let flushCalls = 0;
  const origFlush = QB.Storage.flush.bind(QB.Storage);
  // 首次 flush 失败（模拟事务提交失败），之后放行：回滚本身的落盘要能成功，
  // 否则「回滚后题数」验的是「flush 永远坏」这个不可恢复场景，与条目语义不符。
  QB.Storage.flush = async function () {
    flushCalls++;
    if (flushCalls === 1) throw new Error('模拟 flush 失败');
    return origFlush();
  };
  const res = await QB.DataIO.commitImport(bank, makeResult(40, 'flush失败'), 'paste');
  ok(res === null, 'flush 失败 → 不返回成功结果');
  ok(!ui.toasts.some((t) => t.msg.indexOf('导入完成') >= 0), 'flush 未确认时不发「导入完成」');
  ok(ui.toasts.some((t) => t.msg.indexOf('写入失败') >= 0), '用户看到写入失败提示');
  ok(flushCalls >= 1, '落盘确认确实被 await（flush 被调用 ' + flushCalls + ' 次）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '回滚后题数与导入前一致');
}

/* ================= 6. C015 单小问材料题 → 拒绝导入，0 落库 ================= */
{
  section('单小问材料题：导入期拒绝，0 落库');
  const c6 = await makeQB({});
  const { QB, ui, bank, controls } = c6;
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  // 同一文件里放 1 道正常题 + 1 道单小问材料题：拒绝必须整包生效，正常题也不得落库
  const payload = JSON.stringify([
    { type: 'single', question: '正常题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
    { type: 'material', material: '共享材料', question: '引导语', children: [{ type: 'judge', question: '唯一小问', answer: '正确' }] }
  ]);
  const parsed = await QB.Importers.runImport({ name: '单小问材料.json', text: payload });
  eq((parsed.errors || []).length, 1, 'runImport 标记 1 条致命错误');
  controls.resetSets();
  const setsBefore = controls.sets;
  const res = await QB.DataIO.commitImport(bank, parsed, 'paste');
  ok(res === null, '拒绝导入 → commitImport 返回 null');
  eq(controls.sets - setsBefore, 0, '拒绝时写入次数为 0');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '题库题数不变（同包正常题也不落库）');
  ok(ui.modals.some((h) => h.indexOf('至少 2 个') >= 0), '错误原因可见：弹窗含「至少 2 个」');
  ok(!ui.modals.some((h) => h.indexOf('导入预览') >= 0), '拒绝发生在预览之前');
}

/* ================= 7. C026 批注总量超限 → 拒绝导入，0 落库 ================= */
{
  section('批注总量超限：整包拒绝、原因可见、0 次写入');
  const c7 = await makeQB({});
  const { QB, ui, bank, controls } = c7;
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  const dense = Array.from({ length: 540 }, (_, i) => ({
    type: 'judge', question: '超限题 ' + i, options: [], answer: '正确',
    annotation: '中'.repeat(QB.Annotation.MAX_LENGTH)
  }));
  const payload = {
    questions: dense, format: 'json', warnings: [], errors: [],
    stats: { total: dense.length, byType: { judge: dense.length } }, meta: null
  };
  const check = QB.Annotation.checkTotal(payload.questions);
  ok(!check.ok, '前置：540 题满长汉字批注确实超限（' + check.bytes + 'B > ' + check.limit + 'B）');
  controls.resetSets();
  const setsBefore = controls.sets;
  const res = await QB.DataIO.commitImport(bank, payload, 'json');
  ok(res === null, '超限 → commitImport 返回 null');
  eq(controls.sets - setsBefore, 0, '超限拒绝时写入次数为 0');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '题库题数不变');
  ok(ui.modals.some((h) => h.indexOf('批注总量') >= 0 && h.indexOf('超过上限') >= 0),
    '拒绝原因可见：弹窗含「批注总量」与「超过上限」');
  ok(ui.modals.some((h) => h.indexOf('删减批注') >= 0), '弹窗给出明确处理方式（删减批注/导入不含批注版本）');
  ok(!ui.modals.some((h) => h.indexOf('导入预览') >= 0), '拒绝发生在预览之前');
}

/* ================= 8. R-20 导入体积预检（读取前拒绝） ================= */
{
  section('体积预检：超限在读取前拒绝、0 次写入');
  const c8 = await makeQB({});
  const { QB, ui, bank, controls } = c8;
  const LIMIT = QB.CONFIG.LIMITS.IMPORT_MAX_BYTES;
  const EXPECTED = 16 * 1024 * 1024;
  eq(LIMIT, EXPECTED, '本地文件导入上限常量 = 16 MiB');
  const over = (LIMIT || EXPECTED) + 1;

  // File-like（instanceof Blob），用自身 size 覆盖避免真的申请 16MB
  const big = Object.create(Blob.prototype);
  Object.defineProperty(big, 'size', { value: over });
  Object.defineProperty(big, 'name', { value: '超大.json' });

  let frCount = 0;
  const origFR = globalThis.FileReader;
  globalThis.FileReader = class {
    constructor() { frCount++; }
    readAsText() { if (this.onload) this.onload(); }
    readAsArrayBuffer() { if (this.onload) this.onload(); }
  };
  const before = (await QB.DB.questions.list(bank.id, {})).items.length;
  controls.resetSets();
  const setsBefore = controls.sets;
  let res;
  try {
    res = await QB.DataIO.importFile(bank, big, QB.Source.KINDS.FILE);
  } finally {
    globalThis.FileReader = origFR;
  }

  eq(frCount, 0, '超限文件未构造/未调用 FileReader（读取前拒绝）');
  eq(controls.sets - setsBefore, 0, '超限拒绝发生在落盘之前（写入 0 次）');
  ok(res === null, 'importFile 返回 null（不谎报成功）');
  ok(!ui.toasts.some((t) => t.msg.indexOf('导入完成') >= 0), '超限时没有「导入完成」toast');
  ok(ui.modals.some((h) => h.indexOf('import-error') >= 0 && h.indexOf('超过导入上限') >= 0),
    '错误弹窗含 .import-error 与「超过导入上限」');
  ok(ui.modals.some((h) => h.indexOf('未读取文件') >= 0), '文案写明未读取文件/未写入题目');
  ok(!ui.modals.some((h) => h.indexOf('导入预览') >= 0), '拒绝发生在预览之前');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, before, '题库题数不变');

  // 二进制快照（{name, arrayBuffer}）同样按 byteLength 预检
  controls.resetSets();
  const sets2 = controls.sets;
  const res2 = await QB.DataIO.importFile(bank,
    { name: '超大.qbk', arrayBuffer: { byteLength: over } }, QB.Source.KINDS.FILE);
  eq(controls.sets - sets2, 0, '二进制快照超限同样 0 次写入');
  ok(res2 === null && ui.modals.some((h) => h.indexOf('超过导入上限') >= 0),
    '二进制快照超限被拒且原因可见');

  // 边界开区间：恰好等于上限不拒收，超过 1 字节才拒收
  const edge = await QB.Importers.runImport({ name: '边界.json', size: LIMIT, text: '[]' });
  eq((edge.errors || []).length, 0, 'size 恰好 = 上限时不做体积拒收');
  const overEdge = await QB.Importers.runImport({ name: '边界.json', size: over, text: '[]' });
  eq((overEdge.errors || []).length, 1, 'size = 上限 + 1 时预检拒收（errors 1 条）');
  ok(overEdge.meta && overEdge.meta.migration && overEdge.meta.migration.supported === false,
    '预检拒收标记 migration.supported=false');
}

/* ================= 9. R-20 落盘顺序：成功 toast 不早于落盘 ================= */
{
  section('落盘顺序：成功 toast 不早于落盘确认');
  const c9 = await makeQB({});
  const { QB, ui, bank, controls } = c9;
  controls.quota.chars = null;
  const events = [];
  const origForce = QB.Storage.forceSync;
  const origFlush = QB.Storage.flush;
  QB.Storage.forceSync = function () { events.push('persist'); return origForce.apply(QB.Storage, arguments); };
  QB.Storage.flush = async function () { events.push('flush'); return origFlush.apply(QB.Storage, arguments); };
  const origToast = ui.toast;
  ui.toast = function (msg, kind) {
    events.push(msg.indexOf('导入完成') >= 0 ? 'success' : 'toast');
    return origToast.call(ui, msg, kind);
  };
  let res;
  try {
    res = await QB.DataIO.commitImport(bank, makeResult(5, '顺序'), 'paste');
  } finally {
    ui.toast = origToast;
    QB.Storage.forceSync = origForce;
    QB.Storage.flush = origFlush;
  }
  const successIdx = events.indexOf('success');
  const persistIdx = events.indexOf('persist');
  const flushIdx = events.indexOf('flush');
  const writeIdx = Math.max(persistIdx, flushIdx);
  ok(!!res && res.inserted === 5, '顺序用例导入成功（inserted=5）');
  ok(successIdx >= 0, '成功 toast 存在');
  ok(writeIdx >= 0 && successIdx > writeIdx,
    '成功 toast 在落盘确认之后（persist@' + persistIdx + ', flush@' + flushIdx + ', success@' + successIdx + '）');
}

/* ================= 10. 配额口径（D-Q=A 修订）：estimate 只作诊断 ================= */
{
  section('P0-6 配额口径：estimate 是物理字节，只作诊断、不参与准入');
  const raw = new Map();
  const H = await createHarness(ROOT, {
    raw: raw,
    indexedDB: createMemoryIDB(),
    storageEstimate: () => ({ quota: 100000, usage: 95000 })
  });
  H.QB.DB.init();
  const b = await H.QB.DB.banks.create({ name: 'P0-6库' });
  await H.QB.Storage.initStore();
  await H.QB.Store.migrateToIdb(H.QB.Store.lsSource());
  H.QB.Storage.adoptStore({ mode: 'idb', records: await H.QB.Store.readAll(true) });
  await H.QB.Storage.ensureAll();
  const big = {
    type: 'single',
    question: 'x'.repeat(4000),
    options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }],
    answer: 'A'
  };
  const fit = await H.QB.Quota.canFitQuestionsAsync([big]);
  eq(fit.checked, false, 'estimate 仅诊断 → checked:false（不冒充已检查）');
  eq(fit.ok, true, '物理字节不进入限额判断（不因 estimate 接近上限而误拒）');
  eq(fit.available, null, '不把物理字节当作字符口径的可用空间交付');
  const est = await H.QB.Quota.estimateAsync();
  ok(!!est && est.usage === 95000, 'estimate 仍可读（诊断用途：物理字节 ' + (est && est.usage) + '）');
  const res = await H.QB.DB.questions.insertMany(b.id, [big]);
  eq(res.inserted, 1, '写入路径不依赖 estimate 预检（由落盘回读 + 回滚兜底）');
  eq(await H.QB.DB.questions.count(b.id), 1, '题目已落库 1 条（未半写）');
}

{
  section('P0-6 estimate 不可用：显式退化，不误拒');
  const raw = new Map();
  const H = await createHarness(ROOT, { raw: raw, indexedDB: createMemoryIDB() });
  H.QB.DB.init();
  const b = await H.QB.DB.banks.create({ name: 'P0-6退化库' });
  await H.QB.Storage.initStore();
  await H.QB.Store.migrateToIdb(H.QB.Store.lsSource());
  H.QB.Storage.adoptStore({ mode: 'idb', records: await H.QB.Store.readAll(true) });
  await H.QB.Storage.ensureAll();
  const fit = await H.QB.Quota.canFitQuestionsAsync([{ question: '普通题' }]);
  eq(fit.checked, false, 'estimate 不可用 → checked:false（不冒充已检查）');
  eq(fit.ok, true, 'estimate 不可用 → 不误拒');
  const res = await H.QB.DB.questions.insertMany(b.id, [{
    type: 'judge', question: '退化路径写入', answer: '正确'
  }]);
  eq(res.inserted, 1, '退化为原有写入路径，导入成功');
}

/* ================= 11. 粘贴入口保留致命 errors ================= */
{
  section('粘贴入口保留致命 errors（整包拒绝不被绕过）');
  const h = await createHarness(ROOT, {});
  // 粘贴弹窗需要真正的「解析预览」点击与 textarea 值；makeModalUI 只自动点「导入预览」，故单独构造
  const ui = {
    toasts: [], modals: [],
    renderImportChecksum() { return ''; },
    closeModal() { },
    toast(msg, kind) { ui.toasts.push({ msg: msg, kind: kind }); },
    openModal(html, setup) {
      ui.modals.push(html);
      const nodes = new Map();
      const node = (sel) => {
        if (!nodes.has(sel)) {
          nodes.set(sel, {
            onclick: null, checked: false,
            value: sel === '#paste-area' ? '{"questions":[]}' : '',
            appendChild() { }, insertBefore() { }, setAttribute() { },
            parentNode: null
          });
        }
        return nodes.get(sel);
      };
      const modal = { querySelector(sel) { return node(sel); }, appendChild() { } };
      if (setup) setup(modal);
      const okBtn = nodes.get('[data-action="modal-ok"]');
      // 先点「解析预览」；若进入预览弹窗，再点「导入」完成落库（修复前会走到这一步）
      if (okBtn && typeof okBtn.onclick === 'function' &&
          (html.indexOf('解析预览') >= 0 || html.indexOf('导入预览') >= 0)) okBtn.onclick();
    }
  };
  h.window.QB.UIRenderer = ui;
  const code = fs.readFileSync(path.join(ROOT, 'js', 'modules', 'data-io.js'), 'utf8');
  new Function('window', 'globalThis', 'indexedDB', 'BroadcastChannel', code)(
    h.window, h.window, h.window.indexedDB, h.window.BroadcastChannel);
  const QB = h.QB;
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '粘贴 errors 库' });
  // 解析层报告致命 errors，但同包仍有 1 道正常题：commitImport 必须整包拒绝（0 写入）
  const origRunImport = QB.Importers.runImport;
  QB.Importers.runImport = async () => ({
    questions: [{ type: 'single', question: '正常题', options: [{ letter: 'A', text: '甲' }], answer: 'A' }],
    warnings: [],
    errors: ['材料题至少需要 2 个小问'],
    format: 'json',
    stats: { byType: { single: 1 }, total: 1 },
    meta: null
  });
  let res;
  try {
    res = await QB.DataIO.importTextFlow(bank);
  } finally {
    QB.Importers.runImport = origRunImport;
  }
  eq(res, null, '有致命 errors 时 importTextFlow 返回 null（整包拒绝）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, 0, '拒绝时 0 题落库（errors 未被丢弃）');
  ok(ui.modals.some((html) => html.indexOf('导入未完成') >= 0), '拒绝原因可见（弹窗含「导入未完成」）');
}

/* ================= 12. P1-12 未落库时回收导入写入的图片资产 ================= */
{
  section('P1-12 未落库时回收本次导入写入的图片资产');
  const h = await createHarness(ROOT, {});
  let previewAction = 'cancel'; // 'cancel' = 预览里点取消；'ok' = 点导入
  const ui = {
    toasts: [], modals: [],
    renderImportChecksum() { return ''; },
    closeModal() { },
    toast(msg, kind) { ui.toasts.push({ msg: msg, kind: kind }); },
    openModal(html, setup) {
      ui.modals.push(html);
      const nodes = new Map();
      const node = (sel) => {
        if (!nodes.has(sel)) {
          nodes.set(sel, { onclick: null, checked: false, appendChild() { }, insertBefore() { }, setAttribute() { }, parentNode: null });
        }
        return nodes.get(sel);
      };
      const modal = { querySelector(sel) { return node(sel); }, appendChild() { } };
      if (setup) setup(modal);
      if (html.indexOf('导入预览') >= 0) {
        const sel = previewAction === 'cancel' ? '[data-action="modal-cancel"]' : '[data-action="modal-ok"]';
        const btn = nodes.get(sel);
        if (btn && typeof btn.onclick === 'function') btn.onclick();
      }
    }
  };
  h.window.QB.UIRenderer = ui;
  const code = fs.readFileSync(path.join(ROOT, 'js', 'modules', 'data-io.js'), 'utf8');
  new Function('window', 'globalThis', 'indexedDB', 'BroadcastChannel', code)(
    h.window, h.window, h.window.indexedDB, h.window.BroadcastChannel);
  const QB = h.QB;
  QB.DB.init();
  QB.Assets.useDriver(QB.Assets.memoryDriver());
  const bank = await QB.DB.banks.create({ name: 'P1-12 孤儿回收库' });

  const imgBytes = new TextEncoder().encode('P1-12-orphan-image');
  const imgId = QB.Assets.idFor(imgBytes);
  const qbk = QB.Qbk.buildBundle('bank.json', JSON.stringify({
    app: QB.CONFIG.APP_NAME, bank: { name: '孤儿回收' },
    questions: [{ type: 'judge', question: '看图 ![](asset:' + imgId + ')', options: [], answer: '正确' }]
  }), [{ id: imgId, bytes: imgBytes, mime: 'image/png' }]);

  // ① 解析阶段写入资产，结果携带「本次新建」id
  const parsed = await QB.Importers.runImport({ name: 'orphan.qbk', arrayBuffer: qbk });
  eq(parsed.assetIds.join(','), imgId, 'runImport 返回本次新建资产 id');
  eq((await QB.Assets.ids()).length, 1, '解析后资产已入库（1 条）');

  // ② 整包拒绝（致命 errors）→ 资产回收
  const rejected = await QB.DataIO.commitImport(bank, Object.assign({}, parsed, { errors: ['材料题至少需要 2 个小问'] }), null);
  eq(rejected, null, '整包拒绝返回 null');
  eq((await QB.Assets.ids()).length, 0, '整包拒绝后本次新建资产被回收（孤儿 0）');

  // ③ 用户在预览里取消 → 资产回收
  const parsed2 = await QB.Importers.runImport({ name: 'orphan2.qbk', arrayBuffer: qbk });
  eq(parsed2.assetIds.join(','), imgId, '再次解析：内容寻址重新新建 1 条（上次已回收）');
  const cancelled = await QB.DataIO.commitImport(bank, parsed2, null);
  eq(cancelled, null, '预览取消返回 null');
  eq((await QB.Assets.ids()).length, 0, '预览取消后本次新建资产被回收（孤儿 0）');

  // ④ 导入前已存在的资产不算新建，拒绝时不误删
  await QB.Assets.put(imgBytes, 'image/png');
  QB.Assets.startTracking();
  await QB.Assets.put(imgBytes, 'image/png');
  eq((await QB.Assets.endTrack(false)).length, 0, '追踪不把导入前已存在的资产算作新建');
  const parsed3 = await QB.Importers.runImport({ name: 'orphan3.qbk', arrayBuffer: qbk });
  eq(parsed3.assetIds.length, 0, '去重命中时 assetIds 为空');
  const rejected3 = await QB.DataIO.commitImport(bank, Object.assign({}, parsed3, { errors: ['x'] }), null);
  eq(rejected3, null, '拒绝仍返回 null');
  eq((await QB.Assets.ids()).length, 1, '既有资产不因拒绝被误删');

  // ⑤ 正常落库时资产保留（回收只发生在未落库出口）
  previewAction = 'ok';
  const parsed4 = await QB.Importers.runImport({ name: 'ok.qbk', arrayBuffer: qbk });
  const okRes = await QB.DataIO.commitImport(bank, parsed4, null);
  ok(okRes && okRes.inserted === 1, '正常导入落库 1 题（' + (okRes && okRes.inserted) + '）');
  eq((await QB.Assets.ids()).length, 1, '成功导入后图片资产保留');
  QB.Assets.useDriver(null);
}

/* ================= 13. P1-14 配额估算使用真实分片常量 ================= */
{
  section('P1-14 配额估算使用真实分片常量（QUESTIONS_SHARD_SIZE）');
  const h = await createHarness(ROOT, {});
  const QB2 = h.QB;
  const L = QB2.CONFIG.LIMITS;
  const origShard = L.QUESTIONS_SHARD_SIZE;
  const qs = [];
  for (let i = 0; i < 500; i++) qs.push({ id: 'pq' + i, type: 'judge', question: '题干' + i, options: [], answer: '正确' });
  const est200 = QB2.Quota.estimateQuestions(qs);
  L.QUESTIONS_SHARD_SIZE = 100;
  const est100 = QB2.Quota.estimateQuestions(qs);
  L.QUESTIONS_SHARD_SIZE = origShard;
  ok(est100 > est200, '分片改小 → 估算随之变大（' + est200 + ' → ' + est100 + '）');
  eq(est100 - est200, (Math.ceil(500 / 100) - Math.ceil(500 / 200)) * 160,
    '增量正好等于分片键开销差（3 个分片 × 160B）');

  // 常量缺失：诊断一次 + 保守回退 200（不静默兜底）
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(String(a[0]));
  delete L.QUESTIONS_SHARD_SIZE;
  const estMissing = QB2.Quota.estimateQuestions(qs);
  delete L.QUESTIONS_SHARD_SIZE;
  QB2.Quota.estimateQuestions(qs);
  L.QUESTIONS_SHARD_SIZE = origShard;
  console.warn = origWarn;
  eq(estMissing, est200, '常量缺失时按 200 估算（与默认值一致）');
  eq(warns.length, 1, '常量缺失只诊断一次（实测 ' + warns.length + '）');
  ok(/QUESTIONS_SHARD_SIZE/.test(warns[0] || ''), '诊断文案点出缺失的常量名');
}

/* ================= 汇总 ================= */
console.log('\n========================================');
console.log('import-commit 断言: ' + (pass + failures.length) + '，通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
}
