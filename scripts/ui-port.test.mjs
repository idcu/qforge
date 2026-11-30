/**
 * UI 端口（QB.UIPort）单元测试（T07）
 * 目标：证明 L2 领域模块（导出/备份/同步/导入/题库管理）在「无 DOM」环境下只依赖 L1 端口，
 *      且端口在未注入实现时安全降级、注入后行为与 UIRenderer 一致。
 * 运行：node scripts/ui-port.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const { QB, window } = await createHarness(ROOT);
QB.DB.init();
// bank-manager 不在共享 harness 的加载列表（只有 app-boot 手动加载），本套件为验证其弹窗契约按需加载
new Function('window', 'globalThis',
  fs.readFileSync(path.join(ROOT, 'js/modules/bank-manager.js'), 'utf8'))(window, window);

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;

section('端口默认实现（无注入）安全降级');
{
  QB.UIPort.register(null);
  eq(QB.UIPort.toast('x'), undefined, '未注入时 toast 为 no-op');
  eq(QB.UIPort.openModal('<p>x</p>', () => {}), undefined, '未注入时 openModal 为 no-op');
  eq(QB.UIPort.closeModal(), undefined, '未注入时 closeModal 为 no-op');
  eq(QB.UIPort.renderImportChecksum({ cards: 1 }), '', '未注入时校验和渲染返回空串');
  eq(await QB.UIPort.confirm('确定？', '确定'), false, '未注入时 confirm 视为用户取消');
}

section('注入实现后按约定透传');
{
  const calls = { toast: [], confirm: [], open: [], close: 0, checksum: 0 };
  QB.UIPort.register({
    toast(message, type) { calls.toast.push([message, type]); },
    confirmDialog(message, confirmText, opts) { calls.confirm.push([message, confirmText, opts]); return true; },
    openModal(html, onMount, onClose, returnFocusTo) { calls.open.push([html, typeof onMount, onClose, returnFocusTo]); },
    closeModal() { calls.close++; },
    renderImportChecksum(meta) { calls.checksum++; return '<span>' + meta.cards + '</span>'; }
  });
  QB.UIPort.toast('已保存', 'ok');
  eq(calls.toast.length, 1, 'toast 透传一次');
  eq(calls.toast[0].join('|'), '已保存|ok', 'toast 参数原样透传');
  const confirmed = await QB.UIPort.confirm('覆盖？', '覆盖', { danger: true });
  eq(confirmed, true, 'confirm 将实现返回值规范为布尔 true');
  eq(calls.confirm[0][1], '覆盖', 'confirmDialog 的确认文案原样透传');
  QB.UIPort.openModal('<p>x</p>', () => {}, () => {}, null);
  eq(calls.open.length, 1, 'openModal 透传');
  QB.UIPort.closeModal();
  eq(calls.close, 1, 'closeModal 透传');
  eq(QB.UIPort.renderImportChecksum({ cards: 3 }), '<span>3</span>', '校验和渲染透传');
  // confirmDialog 抛出时按取消处理，不把 UI 异常抛给业务
  QB.UIPort.register({ confirmDialog() { throw new Error('boom'); } });
  eq(await QB.UIPort.confirm('x'), false, '实现抛错时 confirm 降级为 false');
}

section('exporter 批注闸门经端口确认（无 DOM）');
{
  const prevCheck = QB.Annotation.checkTotal;
  const prevText = QB.Annotation.overflowText;
  QB.Annotation.checkTotal = () => ({ ok: false });
  QB.Annotation.overflowText = () => '批注超限';
  try {
    QB.UIPort.register({ confirmDialog: async () => false });
    const canceled = await QB.Exporters.ensureAnnotationBudget('json', { kind: 'bank', questions: [{ id: 'q1' }] });
    eq(canceled.ok, false, '用户取消时导出中止');
    eq(canceled.canceled, true, '取消标记为 canceled');
    QB.UIPort.register({ confirmDialog: async () => true });
    const proceeded = await QB.Exporters.ensureAnnotationBudget('json', { kind: 'bank', questions: [{ id: 'q1' }] });
    eq(proceeded.ok, true, '用户选择继续时导出继续');
    eq(proceeded.omitted, true, '继续导出时标记批注已省略');
  } finally {
    QB.Annotation.checkTotal = prevCheck;
    QB.Annotation.overflowText = prevText;
  }
}

section('backup.confirmRestore 经 openModal/closeModal/toast（无 DOM）');
{
  const els = {};
  const stat = { closed: 0, toasts: [] };
  const fakeModal = {
    querySelector(sel) {
      if (!els[sel]) els[sel] = { checked: false, onclick: null };
      return els[sel];
    }
  };
  QB.UIPort.register({
    openModal(html, onMount) { onMount(fakeModal); },
    closeModal() { stat.closed++; },
    toast(m, t) { stat.toasts.push([m, t]); }
  });
  const parsed = { backup: { data: { 'qb:banks': '[]' }, exportedAt: '2026-11-11' }, assets: [], source: 'unit' };
  const p = QB.Backup.confirmRestore(parsed);
  ok(typeof els['[data-bk="cancel"]'].onclick === 'function', '确认弹窗挂上取消按钮处理器');
  els['[data-bk="cancel"]'].onclick();
  eq(await p, null, '取消恢复返回 null（不写库）');
  eq(stat.closed, 1, '取消时关闭弹窗');
}

section('M-07：Esc（onClose）关闭后自建 Promise 必须 settle');
{
  const els = {};
  const stat = { open: 0, close: 0, onClose: null };
  const stub = () => ({
    value: '', checked: false, disabled: false, textContent: '', onclick: null,
    focus() {}, addEventListener() {}
  });
  const fakeModal = {
    querySelector(sel) {
      if (!els[sel]) els[sel] = stub();
      return els[sel];
    }
  };
  QB.UIPort.register({
    openModal(html, onMount, onClose) {
      stat.open++;
      stat.onClose = typeof onClose === 'function' ? onClose : null;
      if (onMount) onMount(fakeModal);
    },
    closeModal() { stat.close++; },
    toast() {},
    confirmDialog: async () => false,
    renderImportChecksum: () => ''
  });
  const waitOpen = async (n, ms) => {
    const t0 = Date.now();
    while (stat.open < n && Date.now() - t0 < (ms || 2000)) await new Promise((r) => setTimeout(r, 3));
  };

  const pRestore = QB.Backup.confirmRestore({ backup: { data: { 'qb:banks': '[]' }, exportedAt: '2026-11-30' }, assets: [] });
  ok(!!stat.onClose, '恢复备份弹窗登记了 onClose（Esc 有收口）');
  stat.onClose();
  eq(await pRestore, null, 'Esc 关闭恢复备份弹窗 → Promise settle 为 null');

  const bank = await QB.DB.banks.create({ name: 'M07 契约库' });
  const pPaste = QB.DataIO.importTextFlow(bank);
  ok(!!stat.onClose, '粘贴导入弹窗登记了 onClose');
  stat.onClose();
  eq(await pPaste, null, 'Esc 关闭粘贴导入弹窗 → Promise settle 为 null');

  const savedLoc = globalThis.location;
  globalThis.location = { protocol: 'https:', href: 'https://x.test/qforge/' };
  try {
    const pUrl = QB.DataIO.importUrlFlow(bank);
    ok(!!stat.onClose, 'URL 导入弹窗登记了 onClose');
    stat.onClose();
    eq(await pUrl, null, 'Esc 关闭 URL 导入弹窗 → Promise settle 为 null');
  } finally {
    if (savedLoc === undefined) delete globalThis.location; else globalThis.location = savedLoc;
  }

  const pCreate = QB.BankManager.create();
  ok(!!stat.onClose, '新建题库弹窗登记了 onClose');
  stat.onClose();
  eq(await pCreate, null, 'Esc 关闭新建题库弹窗 → Promise settle 为 null');

  const pRename = QB.BankManager.rename(bank);
  ok(!!stat.onClose, '重命名题库弹窗登记了 onClose');
  stat.onClose();
  eq(await pRename, null, 'Esc 关闭重命名题库弹窗 → Promise settle 为 null');

  const exBank = await QB.DB.banks.create({ name: 'M07 导出库' });
  await QB.DB.questions.insertMany(exBank.id, [{
    type: 'single', question: 'M07 契约题干', answer: 'A',
    options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }]
  }], { dedupe: false });

  const beforeExport = stat.open;
  const pExport = QB.Exporters.openFlow({ kind: 'bank', bank: exBank });
  await waitOpen(beforeExport + 1);
  ok(!!stat.onClose, '导出格式弹窗登记了 onClose');
  stat.onClose();
  eq(await pExport, null, 'Esc 关闭导出格式弹窗 → Promise settle 为 null（不下载）');

  const beforeDist = stat.open;
  const pDist = QB.Exporters.distributeFlow({ kind: 'bank', bank: exBank });
  await waitOpen(beforeDist + 1);
  ok(!!stat.onClose, '分发题包弹窗登记了 onClose');
  stat.onClose();
  eq(await pDist, null, 'Esc 关闭分发题包弹窗 → Promise settle 为 null');
}

section('M-07：Esc 之后调用方（await 处）必须继续执行');
{
  const els = {};
  const stat = { open: 0, onClose: null, close: 0 };
  const stub = () => ({
    value: '', checked: false, disabled: false, textContent: '', onclick: null,
    focus() {}, addEventListener() {}
  });
  const fakeModal = { querySelector(sel) { if (!els[sel]) els[sel] = stub(); return els[sel]; } };
  QB.UIPort.register({
    openModal(html, onMount, onClose) {
      stat.open++;
      stat.onClose = typeof onClose === 'function' ? onClose : null;
      if (onMount) onMount(fakeModal);
    },
    closeModal() { stat.close++; },
    toast() {},
    confirmDialog: async () => false,
    renderImportChecksum: () => ''
  });
  const waitOnClose = async (ms) => {
    const t0 = Date.now();
    while (!stat.onClose && Date.now() - t0 < (ms || 2000)) await new Promise((r) => setTimeout(r, 3));
    return stat.onClose;
  };

  // prompt 类：新建题库（调用点 `const bank = await create(); if (!bank) return;`）
  const createFlow = (async () => {
    const created = await QB.BankManager.create();
    return created ? 'created' : 'aborted'; // 只有 Esc 收口后才会走到这里
  })();
  (await waitOnClose())();
  eq(await createFlow, 'aborted', 'Esc 后新建题库的调用方继续执行并走取消分支');

  const bank = await QB.DB.banks.create({ name: 'M07 续行库' });
  await QB.DB.questions.insertMany(bank.id, [{
    type: 'single', question: 'M07 续行题干', answer: 'A',
    options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }]
  }], { dedupe: false });

  // prompt 类：导出格式（Esc 后不得继续构建/下载）
  stat.onClose = null;
  const exportFlow = (async () => {
    const r = await QB.Exporters.openFlow({ kind: 'bank', bank: bank });
    return r ? 'exported' : 'aborted';
  })();
  (await waitOnClose())();
  eq(await exportFlow, 'aborted', 'Esc 后导出流程继续执行并中止（不产出文件）');

  // confirm 类：恢复备份（Esc 等价「取消」，不得写库）
  stat.onClose = null;
  const restoreFlow = (async () => {
    const r = await QB.Backup.confirmRestore({ backup: { data: { 'qb:banks': '[]' }, exportedAt: '2026-11-30' }, assets: [] });
    return r ? 'restored' : 'canceled';
  })();
  (await waitOnClose())();
  eq(await restoreFlow, 'canceled', 'Esc 后恢复流程继续执行并走取消分支（不写库）');

  // alert 类（无 Promise，弹出前已 settle）：不得改变返回值，关闭路径只有一个且真的会关
  delete els['[data-action="modal-ok"]'];   // 清掉上一个弹窗留下的桩，确保断言的是本次弹窗绑定的处理
  const alertResult = await QB.DataIO.commitImport(bank,
    { questions: [], warnings: ['解析为空：未识别到题目'], errors: [], format: 'text', stats: {} }, null);
  eq(alertResult, null, 'alert 类弹窗（导入失败）弹出前已 settle，返回 null');
  ok(stat.open > 0, '导入失败确实弹出了可停留的 alert 弹窗');
  const okBtn = els['[data-action="modal-ok"]'];
  ok(!!okBtn && typeof okBtn.onclick === 'function', 'alert 弹窗的「关闭」按钮绑定了点击处理');
  const closeBefore = stat.close;
  okBtn.onclick();
  eq(stat.close, closeBefore + 1, '点「关闭」确实关闭弹窗（不是只把按钮放上去）');
  // 关闭后再次触发：弹窗状态没有残留，第二次同样弹出并同样返回 null（旧断言只写了 ok(true)）
  const openBefore = stat.open;
  const again = await QB.DataIO.commitImport(bank,
    { questions: [], warnings: ['解析为空：未识别到题目'], errors: [], format: 'text', stats: {} }, null);
  eq(again, null, '再次导入失败仍返回 null');
  eq(stat.open, openBefore + 1, 'alert 弹窗可再次弹出（关闭后无卡死状态）');
}

section('静态：5 个 L2 模块不再直接引用 UIRenderer');
{
  const files = ['exporter.js', 'backup.js', 'sync-dav.js', 'data-io.js', 'bank-manager.js'];
  files.forEach((f) => {
    const src = fs.readFileSync(path.join(ROOT, 'js/modules', f), 'utf8');
    ok(src.indexOf('QB.UIRenderer') < 0, f + ' 只经 QB.UIPort 提示/确认');
  });
}

if (failures.length) {
  console.error('\n失败 ' + failures.length + ' 项：');
  failures.forEach((f) => console.error('  ✗ ' + f));
  process.exitCode = 1;
} else {
  console.log('通过: ' + pass + '，失败: 0');
  process.exitCode = 0;
}
