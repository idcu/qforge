/**
 * 按需加载器单元测试（Node）：loader.js 的并发去重与失败重试（L-05）。
 *
 * 为什么需要它：`ensure(['import','editor'])` 并发时两个包共享 adapters 三个文件，
 * 旧实现先看 injected 再 await 注入，两边都看到「未注入」→ 同一脚本注入两次、
 * 顶层代码执行两次。这是纯 Promise/调度缺陷，可以在 Node 里用最小文档桩精确复现
 * （脚本注入由桩的 appendChild 触发 onload/onerror，不涉及真实渲染）。
 *
 * 运行：node scripts/loader.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');
const LOADER_SRC = fs.readFileSync(path.join(QB_DIR, 'js/modules/loader.js'), 'utf8');

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;

/**
 * 最小文档桩：只实现 loader 用到的那几个方法。
 * appendChild 立刻登记脚本，异步（setTimeout 0）触发 onload/onerror，模拟真实注入顺序。
 */
function createDoc(opts) {
  const o = opts || {};
  const failing = new Set(o.failing || []);
  const delayFor = typeof o.delayFor === 'function' ? o.delayFor : () => 0;
  const appended = [];
  const attached = [];
  const loaded = new Set(); // 已真正执行（onload 触发过）的 URL
  const head = {
    appendChild(el) {
      const url = el.getAttribute('data-qf-src');
      appended.push({ url: url, src: el.src, retried: /[?&]r=1$/.test(String(el.src)) });
      attached.push(el);
      el.parentNode = head;
      setTimeout(() => {
        if (failing.has(url)) { if (el.onerror) el.onerror(); } else {
          loaded.add(url);
          if (el.onload) el.onload();
        }
      }, delayFor(url));
      return el;
    },
    removeChild(el) {
      const i = attached.indexOf(el);
      if (i >= 0) attached.splice(i, 1);
      el.parentNode = null;
      return el;
    }
  };
  const doc = {
    head: head,
    documentElement: head,
    createElement(tag) {
      const attrs = Object.create(null);
      return {
        tagName: String(tag).toUpperCase(),
        src: '',
        async: false,
        parentNode: null,
        onload: null,
        onerror: null,
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; }
      };
    },
    querySelector(sel) {
      const m = /^script\[data-qf-src="(.*)"\]$/.exec(String(sel || ''));
      if (!m) return null;
      return attached.find((el) => el.getAttribute('data-qf-src') === m[1]) || null;
    }
  };
  return { doc: doc, appended: appended, attached: attached, loaded: loaded };
}

/** 在独立 sandbox 里执行 loader.js（每个用例一份干净的 pending/injected 状态） */
function loadLoader(doc) {
  const sandbox = { QB: {} };
  new Function('window', 'document', LOADER_SRC)(sandbox, doc);
  return sandbox.QB;
}

function countUrls(list) {
  const counts = Object.create(null);
  list.forEach((a) => { counts[a.url] = (counts[a.url] || 0) + 1; });
  return counts;
}

section('清单自洽：跨包共享文件确实存在（让下面的去重断言有意义）');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  const imp = QB.BUNDLES.import || [];
  const ed = QB.BUNDLES.editor || [];
  const shared = imp.filter((f) => ed.indexOf(f) >= 0);
  ok(shared.length >= 3, 'import 与 editor 共享 ≥3 个文件（实测 ' + shared.length + '）', shared.join('、'));
  eq(shared.length, new Set(shared).size, '共享清单本身无重复项');
}

section('并发 ensure 不重复注入（L-05）');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  const shared = QB.BUNDLES.import.filter((f) => QB.BUNDLES.editor.indexOf(f) >= 0);

  const both = await Promise.all([QB.Loader.ensure('import'), QB.Loader.ensure('editor')]);
  eq(both.join(','), 'true,true', '两个包并发 ensure 均就绪');

  const counts = countUrls(d.appended);
  const dup = shared.filter((u) => counts[u] !== 1);
  eq(dup.length, 0, '共享文件恰好注入一次（重复项：' + (dup.join('、') || '无') + '）');

  const urls = d.appended.map((a) => a.url);
  eq(urls.length, new Set(urls).size, '注入序列无任何重复 URL（共 ' + urls.length + ' 次）');

  const union = new Set(QB.BUNDLES.import.concat(QB.BUNDLES.editor));
  eq(new Set(urls).size, union.size, '并集文件全部注入（' + union.size + ' 个）');

  // 顺序即依赖：同一包内文件按清单顺序注入（并发时两包交错，但各自相对顺序必须保持）
  const posOf = (u) => urls.indexOf(u);
  const ordered = QB.BUNDLES.import.every((u, i, arr) => i === 0 || posOf(arr[i - 1]) < posOf(u));
  ok(ordered, 'import 包内注入顺序与清单一致（前一个 onload 之后才注下一个）');
}

section('并发 ensure 等到共享文件真正执行完（L-05 原子性）');
{
  const probe = loadLoader(createDoc().doc);
  const shared = probe.BUNDLES.import.filter((f) => probe.BUNDLES.editor.indexOf(f) >= 0);
  // 两个包的清单都以 adapters-normalize 开头：把它做成慢文件。
  // 旧实现里后启动的包在 DOM 里看到（尚未 onload 的）元素就跳过 → 该包提前 resolve，
  // 调用方此刻还拿不到 QB.Adapters；按 URL 单飞后两边等的是同一个 Promise。
  const slow = shared[0];
  const d = createDoc({ delayFor: (u) => (u === slow ? 40 : 0) });
  const QB = loadLoader(d.doc);
  const settled = [];
  await Promise.all([
    QB.Loader.ensure('import').then(() => settled.push({
      name: 'import', missing: shared.filter((u) => !d.loaded.has(u))
    })),
    QB.Loader.ensure('editor').then(() => settled.push({
      name: 'editor', missing: shared.filter((u) => !d.loaded.has(u))
    }))
  ]);
  const bad = settled.filter((s) => s.missing.length);
  eq(bad.length, 0, '两个包 resolve 时共享文件均已执行完（未就绪：'
    + (bad.map((s) => s.name + ':' + s.missing.join('/')).join(' | ') || '无') + '）');
  eq(d.appended.filter((a) => a.url === slow).length, 1, '慢的共享文件仍只注入一次');
}

section('同包重复 ensure 与已注入跳过');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  await QB.Loader.ensure('import');
  const first = d.appended.length;
  await QB.Loader.ensure('import');
  eq(d.appended.length, first, '再次 ensure 同一包不重复注入（' + first + ' → ' + d.appended.length + '）');
  eq(first, QB.BUNDLES.import.length, '首次 ensure 注入全部 ' + QB.BUNDLES.import.length + ' 个文件');
}

section('READY 快路径：模块已存在时不再注入');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  QB.Importers = { runImport() {} };
  eq(await QB.Loader.ensure('import'), true, 'QB.Importers 已存在时 ensure 直接就绪');
  eq(d.appended.length, 0, 'READY 状态下不注入任何脚本');
}

section('已在 DOM 中的脚本不重复注入');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  const preloaded = QB.BUNDLES.editor.slice(0, 3);
  preloaded.forEach((u) => {
    const el = d.doc.createElement('script');
    el.setAttribute('data-qf-src', u);
    d.doc.head.appendChild(el);
  });
  const seeded = d.appended.length;
  await QB.Loader.ensure('editor');
  const counts = countUrls(d.appended);
  preloaded.forEach((u) => eq(counts[u], 1, '预置脚本不重复注入：' + u));
  eq(d.appended.length - seeded, QB.BUNDLES.editor.length - preloaded.length,
    '只补注入缺失文件（' + (QB.BUNDLES.editor.length - preloaded.length) + ' 个）');
}

section('失败重试与 pending 清理');
{
  const bad = 'js/importers/adapters.js';
  const d = createDoc({ failing: [bad] });
  const QB = loadLoader(d.doc);

  let msg = '';
  try { await QB.Loader.ensure('import'); } catch (e) { msg = e.message; }
  ok(/脚本加载失败/.test(msg) && msg.indexOf(bad) >= 0, '单文件持续失败时 reject 且错误信息含文件路径');
  const firstRun = d.appended.filter((a) => a.url === bad);
  eq(firstRun.length, 2, '失败先自动重试一次（共 2 次尝试）');
  ok(firstRun[1].retried && /[?&]r=1$/.test(firstRun[1].src), '第二次尝试带 ?r=1 绕过缓存');

  const before = d.appended.length;
  let msg2 = '';
  try { await QB.Loader.ensure('import'); } catch (e) { msg2 = e.message; }
  ok(/脚本加载失败/.test(msg2), '失败后 pending 已清理：再次 ensure 会重跑而不是复用失败的 Promise');
  const secondRun = d.appended.filter((a) => a.url === bad);
  eq(secondRun.length, 4, '重试只从失败文件继续（该文件再次 2 次尝试）');
  eq(d.appended.length - before, 2, '已就绪文件不再重复注入（只补失败文件的 2 次尝试）');

  // 失败不写 injected：另一个可加载环境下同一清单仍能完整注入
  const okDoc = createDoc();
  const QB3 = loadLoader(okDoc.doc);
  ok((await QB3.Loader.ensure('import')) === true, '换到可加载环境后同包 ensure 成功（失败未污染清单）');
}

section('未知包名');
{
  const d = createDoc();
  const QB = loadLoader(d.doc);
  let msg = '';
  try { await QB.Loader.ensure('nope'); } catch (e) { msg = e.message; }
  ok(/未知按需包/.test(msg), '未知包名 reject 且提示可读（实测「' + msg + '」）');
  eq(d.appended.length, 0, '未知包名不注入任何脚本');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('按需加载器单元测试全部通过 ✅');
}
