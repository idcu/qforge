/**
 * 文档数字一致性校验（开发工具，零依赖）
 *
 * 目的（C2）：README / docs/DEVELOPMENT.md 等文档里的「断言数、运行项数、门禁数、首屏体积」
 * 一律由本脚本**实测复算**并逐项比对，消除人工改数字造成的漂移。
 *
 * 三种模式：
 *   （默认）live   ：逐项实测（spawn 全部套件 + bench --assert + 首屏 gzip），用于本地提交前校验；
 *   --write        ：同 live，并把实测结果写入 scripts/docs-baseline.json（数字有意变化时刷新基线）；
 *   --static       ：CI 轻量模式，不 spawn 套件、不跑 bench——套件/断言/门禁取基线，
 *                    但**基线自身必须自洽**（合计=逐套件之和、运行项/套件数与磁盘一致），
 *                    运行项与首屏体积仍实时读取文件（新增/删除测试文件或前端资源时依然会报漂移）。
 *
 * 校验口径：
 *   1. 各套件断言数：逐个 spawn 测试文件，取末尾「通过: N」（static 模式取基线）；
 *   2. 合计断言数与套件数：求和 + 文件计数；
 *   3. 性能门禁项数：跑 `bench.mjs --assert`，数「  ✓ 」「  ✗ 」行（static 模式取基线）；
 *      并与 `bench.mjs` 的 `GATE_TOTAL` 声明、`docs-baseline.json` 的 gateCount 三方对账——
 *      只比较文档与其中一方，会让「代码加删门禁、基线没刷新」长期存在（2026-11-12 的 66/63 即此）。
 *   4. 首屏静态体积：index.html 引用的 css/script + Worker/sw/manifest/图标，逐文件 gzip -9（始终实测）。
 *
 * **C004 修的两个「静默绿」**：
 *   - 文档里出现了 `scripts/<suite>.test.mjs` 却没有断言数字时，旧实现直接 `return`（当作没看见）；
 *     现在判失败——「数字被删掉」必须与「数字写错」一样红。
 *   - 基线文件被手改（如 totalAssertions 写成 4852、counts 少一项）时，静态模式只读不核对；
 *     现在基线与逐套件之和、运行项数、套件文件数必须自洽。
 *
 * 运行：node scripts/docs-check.mjs [--static|--write|--selftest]
 * 退出码：0 全部一致；1 存在漂移（逐条打印「文档值 vs 实测值」）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(__dirname, 'docs-baseline.json');
const ARGS = new Set(process.argv.slice(2));
const MODE = ARGS.has('--static') ? 'static' : ARGS.has('--write') ? 'write' : 'live';
const SELFTEST = ARGS.has('--selftest');
const problems = [];

/* ---------- 1. 套件清单（始终实时，读到新增/删除测试文件） ---------- */
const suiteFiles = fs.readdirSync(__dirname)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();
const runOrder = ['smoke-test.mjs', ...suiteFiles];

/* ---------- 1b. 按需包体积上限（机器可读，唯一来源是 check-bundle-size.mjs 的 LIMITS） ----------
 * 这里**不复制**上限数字，只从脚本源码解析 `const LIMITS = { … }`：
 *   - 脚本、基线、BENCH.md 三处必须一致，改任一处而另两处没跟都会红；
 *   - BENCH.md 只保留一行固定形状的锚点，叙述段可以随便改格式而不影响判定；
 *   - 解析失败 = 判据失效，直接红（不允许「解析不到就算过」）。 */
const BUNDLE_CAP_SOURCE = 'scripts/check-bundle-size.mjs';
const BUNDLE_CAP_ORDER = ['backup', 'import', 'editor', 'export', '__all__'];
function readBundleCaps() {
  const src = fs.readFileSync(path.join(ROOT, BUNDLE_CAP_SOURCE), 'utf8');
  const block = src.match(/const LIMITS\s*=\s*\{([\s\S]*?)\n\};/);
  if (!block) return null;
  const caps = {};
  block[1].replace(/([A-Za-z_$][\w$]*)\s*:\s*(\d+)/g, (_, k, v) => { caps[k] = Number(v); return ''; });
  return BUNDLE_CAP_ORDER.every((k) => Number.isInteger(caps[k])) ? caps : null;
}
/* BENCH.md 里的固定锚点（格式固定、位置任意）：
 *   backup 30 / import 65 / editor 27 / export 30 / 全包去重 131 */
const BUNDLE_CAP_ANCHOR = /backup (\d+) \/ import (\d+) \/ editor (\d+) \/ export (\d+) \/ 全包去重 (\d+)/;

/* ---------- 2. 首屏静态体积（始终实时，廉价） ----------
 * 口径（P0-03a，H-02）：
 *   ① gzip 前把 `\r\n` 归一为 `\n`——否则同一内容在 CRLF 工作区与 LF 检出上字节不同，
 *      门禁结果取决于 `core.autocrlf` 而不是内容；
 *   ② 逐文件 `gzip -9` 求和，并记录 Node / zlib 版本（写进基线、打进输出）；
 *   ③ raw 与 gzip 都参与比对（raw 以前完全不校验）。
 */
function measureFirstScreen() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
  const firstScreenFiles = [
    'index.html', ...styles, ...scripts,
    'js/workers/fsrs-worker.js', 'sw.js', 'manifest.webmanifest',
    'icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'
  ];
  let rawBytes = 0;
  let gzipBytes = 0;
  firstScreenFiles.forEach((f) => {
    const b = fs.readFileSync(path.join(ROOT, f));
    // 换行归一：只对文本文件做（png 等二进制经 utf8 往返会被改写，等于改口径）
    const isText = /\.(html|js|css|json|webmanifest|svg|txt|md)$/i.test(f);
    const normalized = isText ? Buffer.from(b.toString('utf8').replace(/\r\n/g, '\n'), 'utf8') : b;
    rawBytes += normalized.length;
    gzipBytes += zlib.gzipSync(normalized, { level: 9 }).length;
  });
  return {
    scripts: scripts.length,
    files: firstScreenFiles.length,
    rawKB: (rawBytes / 1024).toFixed(1),
    gzipKB: (gzipBytes / 1024).toFixed(1),
    measure: { newline: 'lf', gzipLevel: 9, node: process.version, zlib: process.versions.zlib }
  };
}

/** 按需包上限三方对账：`check-bundle-size.mjs` 的 LIMITS = 基线 bundleCaps = BENCH.md 锚点。
 *  只比其中两方不够：手改基线、手改文档、改脚本没跟，三种漂移各自都能只动一方而看着像一致。
 *  锚点缺失也判红——文档改格式把这行弄没了，等于这个数字从此不再被复算。 */
function bundleCapProblems(base, caps, docText) {
  const out = [];
  if (!caps) {
    out.push(BUNDLE_CAP_SOURCE + ' 里解析不到 `const LIMITS = { … }`：按需包上限失去单一来源');
    return out;
  }
  const b = base && base.bundleCaps;
  if (!b) {
    out.push('基线缺少 bundleCaps（按需包上限）：运行 node scripts/docs-check.mjs --write 写入');
  } else {
    BUNDLE_CAP_ORDER.forEach((k) => {
      if (Number(b[k]) !== caps[k]) {
        out.push('基线 bundleCaps.' + k + '=' + b[k] + ' 与 ' + BUNDLE_CAP_SOURCE + ' 的 ' + caps[k]
          + ' 不一致（上限改了就 --write 同步基线）');
      }
    });
  }
  const m = docText.match(BUNDLE_CAP_ANCHOR);
  if (!m) {
    out.push('docs/BENCH.md 缺少按需包上限锚点（形如 `backup N / import N / editor N / export N / 全包去重 N`）：'
      + '数字不再被复算');
  } else {
    BUNDLE_CAP_ORDER.forEach((k, i) => {
      if (Number(m[i + 1]) !== caps[k]) {
        out.push('docs/BENCH.md 的 ' + k + ' 上限写着 ' + m[i + 1] + '，' + BUNDLE_CAP_SOURCE + ' 是 ' + caps[k]);
      }
    });
  }
  return out;
}

/** 基线 firstScreen 是否与实测一致（P0-03a：写进基线就必须被读、被比） */
function firstScreenProblems(base, live) {
  const out = [];
  const b = base && base.firstScreen;
  if (!b || b.gzipKB === undefined || b.rawKB === undefined) {
    out.push('基线缺少 firstScreen（gzip/raw）：要么补上并参与比对，要么从基线 schema 删除');
    return out;
  }
  if (String(b.gzipKB) !== String(live.gzipKB)) {
    out.push('基线 firstScreen gzip=' + b.gzipKB + ' 与实测 ' + live.gzipKB
      + ' 不一致（确认无误后运行 node scripts/docs-check.mjs --write）');
  }
  if (String(b.rawKB) !== String(live.rawKB)) {
    out.push('基线 firstScreen raw=' + b.rawKB + ' 与实测 ' + live.rawKB
      + ' 不一致（确认无误后运行 node scripts/docs-check.mjs --write）');
  }
  return out;
}

/** 首屏基线「只减不增」（2026-11-30 体积纪律 C）：--write 允许降低或持平，但不许静默抬高。
 *  这不是新门禁——正常红绿仍由 firstScreenProblems 的「文档=基线=实测」决定；
 *  这里只守写入动作，确因修复净增时必须显式加 --allow-first-screen-raise 并写清增量来源。 */
function firstScreenRaiseProblem(prev, next) {
  const p = prev && prev.firstScreen;
  if (!p) return null;
  const gzUp = Number(next.gzipKB) > Number(p.gzipKB);
  const rawUp = Number(next.rawKB) > Number(p.rawKB);
  if (!gzUp && !rawUp) return null;
  return '首屏只减不增：基线 ' + p.gzipKB + ' KB gzip / ' + p.rawKB + ' KB raw → 实测 '
    + next.gzipKB + ' / ' + next.rawKB + ' KB。确因修复净增时加 --allow-first-screen-raise 重跑，'
    + '并按 docs/BENCH.md §3.2-3 记录增量来源';
}

/* ---------- 2b. 只读打印模式（P0-08 第 3 条：跨 Node 版本首屏对照） ----------
 * CI 的每个 Node 版本各跑一次 `--print-first-screen`，就得到该版本本机的首屏读数；
 * 它不比对基线、不读套件、不跑 bench，**不构成判据**，也不改变任何门禁的红绿。
 * 取数方式见 docs/BENCH.md §0「跨 Node 版本对照」待办块。 */
if (ARGS.has('--print-first-screen')) {
  const fs0 = measureFirstScreen();
  console.log('FIRST_SCREEN node=' + fs0.measure.node + ' zlib=' + fs0.measure.zlib
    + ' files=' + fs0.files + ' scripts=' + fs0.scripts
    + ' gzipKB=' + fs0.gzipKB + ' rawKB=' + fs0.rawKB);
  console.log('（只读打印，不参与判定；同一命令在 CI 的 24 / 26 两格各跑一次即可对照）');
  process.exit(0);
}

/* ---------- 3. 断言数（live/write 实测；static 取基线） ---------- */
function measureSuiteCounts() {
  const counts = {};
  runOrder.forEach((f) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, f)], {
      encoding: 'utf8', cwd: ROOT, maxBuffer: 64 * 1024 * 1024
    });
    const hits = [...((r.stdout || '') + (r.stderr || '')).matchAll(/通过: (\d+)/g)];
    const last = hits.length ? Number(hits[hits.length - 1][1]) : null;
    counts[f] = last;
    if (r.status !== 0 || last === null) {
      problems.push(f + '：套件未正常跑完（exit=' + r.status + '，断言数=' + last + '）');
    }
  });
  return counts;
}

/* ---------- 4. 性能门禁项数（live/write 实测；static 取基线） ---------- */
function measureGates() {
  const bench = spawnSync(process.execPath, ['--expose-gc', path.join(__dirname, 'bench.mjs'), '--assert'], {
    encoding: 'utf8', cwd: ROOT, maxBuffer: 64 * 1024 * 1024
  });
  const out = bench.stdout || '';
  const passed = (out.match(/^  ✓ /gm) || []).length;
  const failed = (out.match(/^  ✗ /gm) || []).length;
  if (bench.status !== 0) {
    problems.push('bench --assert 未通过（exit=' + bench.status + '，✓ ' + passed + ' / ✗ ' + failed + '）');
  }
  return { total: passed + failed, passed, failed };
}

/** bench.mjs 里声明的门禁条数（bench 运行时也会用它核对实跑行数） */
function declaredGates() {
  const m = fs.readFileSync(path.join(__dirname, 'bench.mjs'), 'utf8').match(/const GATE_TOTAL = (\d+);/);
  return m ? Number(m[1]) : null;
}

/**
 * 门禁条数三方对账：`bench.mjs` 声明 = 本次实跑 ✓/✗ 行数 = `docs-baseline.json` 的 gateCount。
 * 只比其中两方不够：代码加删门禁、基线被手改、文档抄错，都可能只动一方而看着像"一致"。
 * 2026-11-12 之前这里没有对账，三档 IDB 写入被重复打印成 66 项（实际 63 项），
 * 而 docs-baseline 一直记 66 没被发现。
 */
function gateCountProblems(declared, executed, baseline, mode) {
  const out = [];
  if (declared === null) {
    out.push('scripts/bench.mjs 缺少 `const GATE_TOTAL = N;` 声明，无法核对门禁条数');
    return out;
  }
  if (executed !== null && declared !== executed) {
    out.push('门禁条数漂移：bench.mjs 声明 ' + declared + ' 项，本次实跑 ' + executed + ' 项');
  }
  if (baseline !== null && declared !== baseline) {
    out.push('门禁条数漂移：bench.mjs 声明 ' + declared + ' 项，docs-baseline.json 记 ' + baseline + ' 项'
      + '（确认无误后运行 node scripts/docs-check.mjs --write）');
  }
  if (mode !== 'write' && baseline !== null && executed !== null && executed !== baseline) {
    out.push('门禁条数漂移：本次实跑 ' + executed + ' 项，docs-baseline.json 记 ' + baseline + ' 项');
  }
  return out;
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE)) {
    console.error('缺少基线 ' + path.relative(ROOT, BASELINE) + '：请先运行 node scripts/docs-check.mjs --write');
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
}

/** 基线自身是否自洽（static 模式拿不到实测，只能核对「基线内部」与磁盘） */
function baselineProblems(base, order, suites) {
  const out = [];
  const counts = base.counts || {};
  const sum = Object.keys(counts).reduce((n, f) => n + (typeof counts[f] === 'number' ? counts[f] : 0), 0);
  if (typeof base.totalAssertions !== 'number') {
    out.push('基线缺少 totalAssertions（请运行 node scripts/docs-check.mjs --write）');
  } else if (sum !== base.totalAssertions) {
    out.push('基线 totalAssertions=' + base.totalAssertions + ' 与逐套件计数之和 ' + sum + ' 不一致（基线被手改或未刷新）');
  }
  if (typeof base.runItems === 'number' && base.runItems !== order.length) {
    out.push('基线 runItems=' + base.runItems + ' ≠ 磁盘运行项 ' + order.length);
  }
  if (typeof base.suiteFiles === 'number' && base.suiteFiles !== suites.length) {
    out.push('基线 suiteFiles=' + base.suiteFiles + ' ≠ 磁盘套件文件 ' + suites.length);
  }
  return out;
}

/* ---------- 5. 文档比对（可独立调用，供 --selftest 用假文本） ---------- */
function failInto(out, file, what, docValue, actual) {
  out.push(file + '：' + what + ' 文档=' + docValue + '，实测=' + actual);
}

/** 校验每一条「运行项」的断言数；数字缺失 = 失败（不允许静默跳过）
 * 匹配按运行项清单（ctx.counts 的键），而不是只看 `*.test.mjs`：
 * `smoke-test.mjs` 这类不以 .test 命名的运行项同样必须被复算。
 * （2026-11-13：该行文档写 731、实跑 751，因命名不匹配长期静默绿。） */
function checkSuiteRows(doc, ctx, out) {
  const runItems = new Set(Object.keys(ctx.counts));
  doc.lines.forEach((line, i) => {
    // 一行可能同时提到非运行项脚本与运行项；取第一个属于运行项清单的匹配，
    // 避免前面的非运行项把后面的运行项遮住。
    const names = [...line.matchAll(/scripts\/([\w.-]+\.mjs)/g)]
      .map((m) => m[1])
      .filter((n) => runItems.has(n));
    if (!names.length) return;
    const name = names[0];
    const isTableRow = /^\|\s*`scripts\//.test(line);
    let actualNum = null;
    if (isTableRow) {
      const m = line.match(/\|\s*\*\*(\d+)\*\*\s*\|/);
      if (m) actualNum = m[1];
    } else if (line.indexOf('`node scripts/' + name) >= 0) {
      const bold = line.match(/\*\*(\d+)\*\*\s*项/);
      const plain = line.match(/（(\d+)\s*项断言/);
      const m = bold || plain;
      if (m) actualNum = m[1];
    } else {
      return;
    }
    if (actualNum === null) {
      failInto(out, doc.rel + ':' + (i + 1), name + ' 行缺少断言数（应写成 **N**）', '(缺失)', ctx.counts[name]);
      return;
    }
    if (Number(actualNum) !== ctx.counts[name]) {
      failInto(out, doc.rel + ':' + (i + 1), name + ' 断言数', actualNum, ctx.counts[name]);
    }
  });
}

/** 校验某类数字的所有出现处 */
function checkPattern(doc, regex, label, actual, pick, out) {
  let m;
  const re = new RegExp(regex.source, regex.flags.indexOf('g') >= 0 ? regex.flags : regex.flags + 'g');
  while ((m = re.exec(doc.text)) !== null) {
    const value = pick ? pick(m) : m[1];
    if (String(value) !== String(actual)) {
      const line = doc.text.slice(0, m.index).split('\n').length;
      failInto(out, doc.rel + ':' + line, label, value, actual);
    }
  }
}

function auditDoc(doc, ctx) {
  const out = [];
  checkSuiteRows(doc, ctx, out);
  // 合计断言数（形如 「3782 / 3782 通过」）
  checkPattern(doc, /(\d+) \/ (\d+) 通过/, '合计断言数', ctx.totalAssertions, (m) => m[1], out);
  // 运行项 / 套件数
  checkPattern(doc, /(\d+) 个运行项（冒烟 \+ (\d+) 套件）/, '运行项数', ctx.runOrder.length, null, out);
  checkPattern(doc, /全部 (\d+) 个 `\*\.test\.mjs`（(\d+) 个运行项）/, '测试文件数', ctx.suiteFiles.length, null, out);
  checkPattern(doc, /(\d+) 个逻辑层测试套件/, '套件数', ctx.runOrder.length, null, out);
  // 门禁项数（README/DEVELOPMENT 各有「N 项阈值」等处）
  checkPattern(doc, /(\d+) 项量级阈值/, '门禁项数', ctx.gateCount, null, out);
  checkPattern(doc, /(\d+) 项阈值/, '门禁项数', ctx.gateCount, null, out);
  // 「期望读数」一行（CURRENT-STATE §3）：必须与 §1 / 基线同一事实源。
  // 2026-11-15 之前这句写 6379 而 §1 与基线都是 6521，长期无人发现——
  // 因为它既不是表格行、也不匹配「N / N 通过」，正好落在所有既有模式之外。
  checkPattern(doc, /(\d+) 个运行项 \/ \d+ 断言/, '运行项数（期望读数）', ctx.runOrder.length, null, out);
  checkPattern(doc, /\d+ 个运行项 \/ (\d+) 断言/, '断言数（期望读数）', ctx.totalAssertions, null, out);
  // 首屏
  checkPattern(doc, /共 (\d+) 个文件/, '首屏文件数', ctx.firstScreen.files, null, out);
  checkPattern(doc, /(\d+) 个 index 内联 js/, '内联 js 数', ctx.firstScreen.scripts, null, out);
  checkPattern(doc, /\*\*(\d+\.\d) KB gzip \/ (\d+\.\d) KB raw\*\*/, '首屏 gzip 体积', ctx.firstScreen.gzipKB, null, out);
  // raw 以前完全不校验（H-02）：同一行里的 raw 值同样要复算
  checkPattern(doc, /\*\*(\d+\.\d) KB gzip \/ (\d+\.\d) KB raw\*\*/, '首屏 raw 体积',
    ctx.firstScreen.rawKB, (m) => m[2], out);
  /* L-28：补三处长期漏检的写法（文档里出现陈旧值却不被判据看见，正是 L-28 的成因）：
     ① DEVELOPMENT §CI 的冒号句式「38 个运行项：冒烟 + 37 套件」——旧模式只认全角括号；
     ② 带千分位的合计「6,594 项断言」——旧模式只认「N / N 通过」；
     ③ README 首屏脚本数「87 个首屏 classic `<script>`」——旧模式只认「N 个 index 内联 js」。 */
  checkPattern(doc, /(\d+) 个运行项[：:]\s*冒烟 \+ (\d+) 套件/, '运行项数（冒号句式）', ctx.runOrder.length, null, out);
  checkPattern(doc, /(\d+) 个运行项[：:]\s*冒烟 \+ (\d+) 套件/, '套件数（冒号句式）',
    ctx.runOrder.length - 1, (m) => m[2], out);
  checkPattern(doc, /([\d,]+) 项断言/, '合计断言数（千分位句式）',
    ctx.totalAssertions, (m) => m[1].replace(/,/g, ''), out);
  checkPattern(doc, /(\d+) 个首屏 classic/, '首屏脚本数', ctx.firstScreen.scripts, null, out);
  return out;
}

function readDoc(rel) {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return { rel, text, lines: text.split(/\r?\n/) };
}

/* ---------- 5.1 章节标题唯一性（R-16） ----------
 * `## 3.` 这类重复标题在阅读时像「滚动出错」，却不会被任何数字门禁发现（D-3）。
 * 判据分作用域：H1/H2 全文唯一；H3+ 仅在同名 H2 小节内唯一（决策记录类文档
 * 在不同决策小节下重复 `### 现状` 是合法结构，不误杀）。 */
function headingProblems(doc) {
  const out = [];
  const seen = new Map();
  let section = '';
  doc.text.split(/\r?\n/).forEach((line, i) => {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!m) return;
    const level = m[1].length;
    const title = m[2].trim();
    if (level <= 2) section = level === 2 ? title : '';
    const key = level <= 2
      ? m[1] + ' ' + title
      : '##' + section + ' > ' + m[1] + ' ' + title;
    if (seen.has(key)) {
      out.push(doc.rel + ':' + (i + 1) + '：重复章节标题 ' + m[1] + ' ' + title
        + '（首次出现在第 ' + seen.get(key) + ' 行）');
    } else {
      seen.set(key, i + 1);
    }
  });
  return out;
}

/** README 与 docs 目录下全部 .md（递归） */
function markdownFiles() {
  const out = [path.join(ROOT, 'README.md')];
  const walk = (dir) => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) out.push(p);
    });
  };
  walk(path.join(ROOT, 'docs'));
  return out.map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'));
}

/* ---------- 6. 自检：三种「静默绿」都必须被判红 ---------- */
if (SELFTEST) {
  const fakeBase = {
    counts: { 'demo.test.mjs': 5 }, totalAssertions: 5, runItems: 2, suiteFiles: 1
  };
  const ctx = {
    counts: { 'demo.test.mjs': 5 }, totalAssertions: 5, gateCount: 3,
    runOrder: ['smoke-test.mjs', 'demo.test.mjs'], suiteFiles: ['demo.test.mjs'],
    firstScreen: { scripts: 1, files: 1, gzipKB: '1.0', rawKB: '1.0' }
  };
  const cases = [
    {
      name: '文档删掉套件断言数',
      hit: () => {
        const doc = { rel: 'FAKE.md', text: '| `scripts/demo.test.mjs` | 覆盖 |\n', lines: ['| `scripts/demo.test.mjs` | 覆盖 |'] };
        return auditDoc(doc, ctx).length > 0;
      }
    },
    {
      name: '合计断言数改 4853→4852',
      hit: () => {
        const doc = { rel: 'FAKE.md', text: '4 / 4 通过', lines: ['4 / 4 通过'] };
        return auditDoc(doc, ctx).length > 0;
      }
    },
    {
      name: '基线被手改（合计与逐套件之和不等）',
      hit: () => baselineProblems({ ...fakeBase, totalAssertions: 4 }, ctx.runOrder, ctx.suiteFiles).length > 0
    },
    {
      name: '重复章节标题（同作用域出现两次）',
      hit: () => headingProblems({ rel: 'FAKE.md', text: '## 3. 模块清单\n\n## 3. 模块清单\n' }).length > 0
    },
    {
      name: '不同 H2 小节下重复 H3（合法结构，不得误杀）',
      hit: () => headingProblems({
        rel: 'FAKE.md',
        text: '## 决策 A\n\n### 现状\n\n## 决策 B\n\n### 现状\n'
      }).length === 0
    },
    {
      name: '运行项清单外的脚本提及（如 docs-check.mjs）不得误杀',
      hit: () => {
        const doc = { rel: 'FAKE.md', text: '见 `scripts/docs-check.mjs`\n', lines: ['见 `scripts/docs-check.mjs`'] };
        return auditDoc(doc, ctx).length === 0;
      }
    },
    {
      name: 'smoke-test 等非 .test.mjs 运行项数字漂移必须红',
      hit: () => {
        const smokeCtx = Object.assign({}, ctx, {
          counts: Object.assign({}, ctx.counts, { 'smoke-test.mjs': 7 }),
          runOrder: ['smoke-test.mjs', 'demo.test.mjs']
        });
        const doc = {
          rel: 'FAKE.md',
          text: '| `scripts/smoke-test.mjs` | **5** |\n',
          lines: ['| `scripts/smoke-test.mjs` | **5** |']
        };
        return auditDoc(doc, smokeCtx).length > 0;
      }
    },
    {
      name: 'smoke-test 非表格行缺断言数必须红',
      hit: () => {
        const smokeCtx = Object.assign({}, ctx, {
          counts: Object.assign({}, ctx.counts, { 'smoke-test.mjs': 7 }),
          runOrder: ['smoke-test.mjs', 'demo.test.mjs']
        });
        const doc = {
          rel: 'FAKE.md',
          text: '`node scripts/smoke-test.mjs` 覆盖见上\n',
          lines: ['`node scripts/smoke-test.mjs` 覆盖见上']
        };
        return auditDoc(doc, smokeCtx).length > 0;
      }
    },
    {
      name: '非运行项脚本写在前面不得遮住后面的运行项',
      hit: () => {
        const smokeCtx = Object.assign({}, ctx, {
          counts: Object.assign({}, ctx.counts, { 'smoke-test.mjs': 7 }),
          runOrder: ['smoke-test.mjs', 'demo.test.mjs']
        });
        const doc = {
          rel: 'FAKE.md',
          text: '`node scripts/docs-check.mjs` 后跑 `node scripts/smoke-test.mjs`\n',
          lines: ['`node scripts/docs-check.mjs` 后跑 `node scripts/smoke-test.mjs`']
        };
        return auditDoc(doc, smokeCtx).length > 0;
      }
    },
    {
      name: '门禁条数漂移（声明 63 / 实跑 62 / 基线 66）',
      hit: () => gateCountProblems(63, 62, 66, 'static').length > 0
    },
    {
      name: '门禁条数一致（不得误杀）',
      hit: () => gateCountProblems(63, 63, 63, 'write').length === 0
    },
    {
      // CURRENT-STATE §3 曾长期写 6379（§1 与基线 6521），落在所有既有模式之外
      name: '「期望读数」断言数与事实源不一致必须红',
      hit: () => auditDoc({
        rel: 'FAKE.md', text: '期望读数：`test-all` 41 个运行项 / 6379 断言 / 0 失败。',
        lines: ['期望读数：`test-all` 41 个运行项 / 6379 断言 / 0 失败。']
      }, ctx).length > 0
    },
    {
      name: '「期望读数」与事实源一致不得误杀',
      hit: () => auditDoc({
        rel: 'FAKE.md', text: '期望读数：`test-all` 2 个运行项 / 5 断言 / 0 失败。',
        lines: ['期望读数：`test-all` 2 个运行项 / 5 断言 / 0 失败。']
      }, ctx).length === 0
    },
    {
      // P0-03a 负控 ①：基线 firstScreen 被手改
      name: '基线 firstScreen gzip 被手改必须红',
      hit: () => firstScreenProblems(
        { firstScreen: { gzipKB: '330.7', rawKB: '882.3' } },
        { gzipKB: '331.0', rawKB: '882.3' }
      ).length > 0
    },
    {
      // P0-03a 负控 ②：基线 firstScreen 被手改（raw 单独漂移）
      name: '基线 firstScreen raw 被手改必须红',
      hit: () => firstScreenProblems(
        { firstScreen: { gzipKB: '331.0', rawKB: '882.3' } },
        { gzipKB: '331.0', rawKB: '883.1' }
      ).length > 0
    },
    {
      // 体积纪律 C：--write 不得静默抬高首屏基线
      name: '首屏基线只减不增：抬高必须拒写',
      hit: () => !!firstScreenRaiseProblem(
        { firstScreen: { gzipKB: '345.0', rawKB: '918.0' } },
        { gzipKB: '345.1', rawKB: '918.2' }
      )
    },
    {
      // 按需包上限：文档锚点被改必须红（改格式把锚点弄丢也算，走下一个用例）
      name: 'BENCH.md 按需包上限锚点与脚本不一致必须红',
      hit: () => bundleCapProblems(
        { bundleCaps: { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 } },
        { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 },
        '现行上限：backup 30 / import 65 / editor 27 / export 30 / 全包去重 130\n'
      ).length > 0
    },
    {
      name: 'BENCH.md 缺按需包上限锚点必须红（数字不再被复算）',
      hit: () => bundleCapProblems(
        { bundleCaps: { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 } },
        { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 },
        '上限表已被改成散文，锚点没了\n'
      ).length > 0
    },
    {
      name: '按需包上限三方一致不得误杀',
      hit: () => bundleCapProblems(
        { bundleCaps: { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 } },
        { backup: 30, import: 65, editor: 27, export: 30, __all__: 131 },
        '现行上限：backup 30 / import 65 / editor 27 / export 30 / 全包去重 131\n'
      ).length === 0
    },
    {
      name: '首屏基线只减不增：持平与降低都允许',
      hit: () => firstScreenRaiseProblem(
        { firstScreen: { gzipKB: '345.1', rawKB: '918.2' } },
        { gzipKB: '345.1', rawKB: '918.2' }
      ) === null && firstScreenRaiseProblem(
        { firstScreen: { gzipKB: '345.1', rawKB: '918.2' } },
        { gzipKB: '344.9', rawKB: '917.0' }
      ) === null
    },
    {
      // P0-03a 负控 ③：三值并存（文档 331.0 / 实测 331.0 / 基线 330.7）必须指出基线不一致
      name: '三值并存（文档=实测≠基线）必须指出基线不一致',
      hit: () => {
        const doc = {
          rel: 'FAKE.md',
          text: '**共 1 个文件（1 个 index 内联 js），331.0 KB gzip / 1.0 KB raw**\n',
          lines: ['**共 1 个文件（1 个 index 内联 js），331.0 KB gzip / 1.0 KB raw**']
        };
        const live = { scripts: 1, files: 1, gzipKB: '331.0', rawKB: '1.0' };
        const docOk = auditDoc(doc, Object.assign({}, ctx, { firstScreen: live })).length === 0;
        const baseBad = firstScreenProblems({ firstScreen: { gzipKB: '330.7', rawKB: '1.0' } }, live).length > 0;
        return docOk && baseBad;
      }
    },
    {
      // 文档里的 raw 被手改必须红（以前 raw 完全不校验）
      name: '文档首屏 raw 值漂移必须红',
      hit: () => auditDoc({
        rel: 'FAKE.md',
        text: '**1.0 KB gzip / 9.9 KB raw**\n',
        lines: ['**1.0 KB gzip / 9.9 KB raw**']
      }, ctx).length > 0
    },
    {
      // L-28 负控 ①：冒号句式「N 个运行项：冒烟 + M 套件」（DEVELOPMENT §CI 的真实写法）
      name: 'L-28 冒号式运行项数陈旧值必须红',
      hit: () => auditDoc({
        rel: 'FAKE.md',
        text: '99 个运行项：冒烟 + 98 套件\n',
        lines: ['99 个运行项：冒烟 + 98 套件']
      }, ctx).filter((p) => p.indexOf('冒号句式') >= 0).length >= 2
    },
    {
      // L-28 负控 ②：带千分位的合计断言（TESTING 的真实写法）
      name: 'L-28 千分位合计断言陈旧值必须红',
      hit: () => auditDoc({
        rel: 'FAKE.md',
        text: '合计 **1 个运行项、9,999 项断言**\n',
        lines: ['合计 **1 个运行项、9,999 项断言**']
      }, ctx).some((p) => p.indexOf('千分位句式') >= 0)
    }
  ];
  let ok = true;
  cases.forEach((c) => {
    const hit = c.hit();
    console.log('[selftest] ' + c.name + ' → ' + (hit ? '已拦截' : '未拦截（门禁失效）'));
    if (!hit) ok = false;
  });
  process.exit(ok ? 0 : 1);
}

let counts;
let totalAssertions;
let gateCount;

if (MODE === 'static') {
  const base = loadBaseline();
  counts = {};
  runOrder.forEach((f) => {
    if (typeof base.counts?.[f] === 'number') {
      counts[f] = base.counts[f];
    } else {
      problems.push(f + '：基线缺少该套件断言数（新增测试后请运行 node scripts/docs-check.mjs --write）');
      counts[f] = null;
    }
  });
  const stale = Object.keys(base.counts || {}).filter((f) => runOrder.indexOf(f) < 0);
  stale.forEach((f) => problems.push(f + '：基线含已不存在的套件（请运行 node scripts/docs-check.mjs --write）'));
  baselineProblems(base, runOrder, suiteFiles).forEach((p) => problems.push(p));
  totalAssertions = base.totalAssertions;
  gateCount = base.gateCount;
  // 静态模式不能跑 bench，但仍能核对「代码声明」与「基线」：bench.mjs 的 GATE_TOTAL 变了下就会红
  gateCountProblems(declaredGates(), null, base.gateCount, 'static').forEach((p) => problems.push(p));
  console.log('静态模式：' + runOrder.length + ' 个运行项，' + totalAssertions + ' 项断言（基线），'
    + gateCount + ' 项门禁（基线）');
} else {
  counts = measureSuiteCounts();
  totalAssertions = Object.keys(counts).reduce((n, f) => n + (counts[f] || 0), 0);
  const measured = measureGates();
  gateCount = measured.total;
  const baseGate = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')).gateCount : null;
  gateCountProblems(declaredGates(), measured.total, baseGate, MODE).forEach((p) => problems.push(p));
  console.log('实测：' + runOrder.length + ' 个运行项，' + totalAssertions + ' 项断言');
}

const firstScreen = measureFirstScreen();
console.log('实测首屏：' + firstScreen.files + ' 个文件（' + firstScreen.scripts + ' 个内联 js），'
  + firstScreen.gzipKB + ' KB gzip / ' + firstScreen.rawKB + ' KB raw'
  + '（' + firstScreen.measure.node + ' / zlib ' + firstScreen.measure.zlib
  + '；换行已归一为 LF，逐文件 gzip -9）');
if (MODE !== 'static') console.log('实测性能门禁：' + gateCount + ' 项');

// P0-03a：基线 firstScreen 写进去就必须被读、被比（以前只写不比）
if (MODE !== 'write' && fs.existsSync(BASELINE)) {
  const baseFs = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  firstScreenProblems(baseFs, firstScreen).forEach((p) => problems.push(p));
}

/* 按需包上限：单一来源（check-bundle-size.mjs 的 LIMITS），--write 时写进基线 */
const bundleCaps = readBundleCaps();

if (MODE === 'write') {
  const prevBase = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : null;
  if (!ARGS.has('--allow-first-screen-raise')) {
    const raise = firstScreenRaiseProblem(prevBase, firstScreen);
    if (raise) {
      console.error('基线未写入：' + raise);
      process.exit(1);
    }
  }
  const payload = {
    generatedAt: new Date().toISOString(),
    runItems: runOrder.length,
    suiteFiles: suiteFiles.length,
    totalAssertions,
    gateCount,
    counts,
    bundleCaps,
    firstScreen
  };
  fs.writeFileSync(BASELINE, JSON.stringify(payload, null, 2) + '\n');
  console.log('已写入基线 ' + path.relative(ROOT, BASELINE));
}

/* 按需包上限：脚本 / 基线 / BENCH.md 三方一致（static 模式同样执行，不跑套件也守得住）。 */
if (fs.existsSync(BASELINE) && MODE !== 'write') {
  const baseCaps = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  bundleCapProblems(baseCaps, bundleCaps, readDoc('docs/BENCH.md').text).forEach((p) => problems.push(p));
} else if (MODE !== 'write') {
  problems.push('缺少基线 ' + path.relative(ROOT, BASELINE) + '：按需包上限无从对账');
}

// 判据跟着文档走：拆分后（TESTING / BENCH）数字仍在，就必须仍在被复算的范围内。
// 少读一个文件 = 那些读数悄悄不再被校验，而"没红过"看起来与"没问题"一样。
const DOCS_WITH_NUMBERS = [
  'README.md',
  'docs/CURRENT-STATE.md',
  'docs/DEVELOPMENT.md',
  'docs/TESTING.md',
  'docs/TESTING-SUITES.md',
  'docs/BENCH.md',
  'docs/BENCH-DATA.md'
].map(readDoc);

const ctx = { counts, totalAssertions, gateCount, runOrder, suiteFiles, firstScreen };
DOCS_WITH_NUMBERS.forEach((doc) => {
  auditDoc(doc, ctx).forEach((p) => problems.push(p));
});

// R-16：章节标题唯一性（README + docs/**/*.md）
markdownFiles().forEach((rel) => {
  headingProblems(readDoc(rel)).forEach((p) => problems.push(p));
});

console.log('\n================ 文档数字校验 ================');
if (!problems.length) {
  console.log('全部一致 ✅' + (MODE === 'static'
    ? '（静态基线模式：套件数/断言数/门禁项数取 docs-baseline.json；运行项与首屏体积仍实时读取）'
    : ''));
} else {
  problems.forEach((p) => console.log('  ✗ ' + p));
  console.log('共 ' + problems.length + ' 处漂移，请更新文档。');
  process.exit(1);
}
