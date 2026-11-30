#!/usr/bin/env node
/* check-ci-coverage.mjs —— CI 与本地总闸「同一条命令、同一套件集合」自检（零依赖）
 *
 * 为什么需要它：CI 曾长期按「逐套件步骤」维护，24/30——新增套件忘了加步骤时，
 * 缺失的那些套件在 CI 里根本不跑，而 job 仍是绿的。这个脚本把「CI 跑了什么」
 * 变成可断言的事实：
 *
 *   1. logic-tests job 必须存在，且含单步 `run: node scripts/test-all.mjs`；
 *   2. 同一 job 内不得再有逐套件的 `node scripts/<suite>.test.mjs` / smoke-test.mjs 步骤
 *      （混用会让「单步覆盖」重新退化为部分覆盖）；
 *   3. 性能门禁仍保留，且只跑在 Node 24 / Asia-Shanghai 一条腿（`--assert` 必须带）；
 *   4. scripts/test-order.mjs 的 ORDER 与磁盘上的套件集合双向一致
 *      （新增/删除测试文件却没有同步 ORDER，矩阵外的套件就永远跑不到）。
 *
 * 用法：node scripts/check-ci-coverage.mjs [--selftest]
 *   --selftest：在内存里构造两个假工作流（删掉 test-all 步骤 / 混入逐套件步骤），
 *               断言两种都被拦下。拦截=exit 0，放行=exit 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORDER } from './test-order.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github/workflows');
const WORKFLOW = path.join(WORKFLOWS_DIR, 'test.yml');
const SELFTEST = process.argv.slice(2).includes('--selftest');

/**
 * PR 上必须被拦住的门禁脚本（与 package.json 的 verify:fast 口径一致）。
 * M-15：覆盖按「全部工作流」统计——以前只看 test.yml，把某条门禁挪到
 * `.github/workflows/release-check.yml`（只在 tag 触发）里，本地会显示绿，
 * 而 PR 已经不再被它拦住。
 */
const REQUIRED_PR_GATES = [
  ['scripts/docs-check.mjs', '文档数字 / 首屏体积'],
  ['scripts/check-async-hygiene.mjs', '异步卫生'],
  ['scripts/check-bundle-size.mjs', '按需包体积'],
  ['scripts/check-ci-coverage.mjs', 'CI 覆盖自检'],
  ['scripts/docs-links.mjs', '文档链接与版本读数'],
  ['scripts/check-modules.mjs', '装配顺序'],
  ['scripts/check-layers.mjs', '依赖方向'],
  ['scripts/check-deps.mjs', '真实引用 / 越层 / 环'],
  ['scripts/check-csp.mjs', 'CSP 三处同步'],
  ['scripts/check-deletions.mjs', '结构性删除账本'],
  ['scripts/check-changelog.mjs', '变更档案分卷'],
  ['scripts/check-ngm.mjs', 'vendor 接线'],
  ['scripts/test-all.mjs', '全量逻辑层套件'],
  ['scripts/a11y.test.mjs', '无障碍静态门禁'],
  ['scripts/e2e-ci.mjs', '浏览器端到端'],
  ['scripts/bench.mjs', '性能门禁'],
  ['scripts/check-discipline.mjs', '架构纪律看板']
];

/** 读取全部工作流：文件名 → 文本（新增/拆分 workflow 也算覆盖面） */
function readWorkflows(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {};
  fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort()
    .forEach((f) => { out[f] = fs.readFileSync(path.join(dir, f), 'utf8'); });
  return out;
}

/** `on:` 块文本（到下一个顶层键为止） */
function onBlock(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^on:/.test(l));
  if (start < 0) return '';
  if (!/^on:\s*$/.test(lines[start])) return lines[start];
  const buf = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[A-Za-z_]/.test(lines[i])) break;
    buf.push(lines[i]);
  }
  return buf.join('\n');
}

/** 是否在 PR / push 上触发：只有这类工作流才会真正拦住合并 */
function prBlocking(text) {
  return /\bpull_request\b|\bpush\b/.test(onBlock(text));
}

/** 某条门禁脚本出现在哪些工作流里 */
function gateSites(files, script) {
  const esc = script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('\\bnode\\s+(?:--expose-gc\\s+)?' + esc + '\\b');
  return Object.keys(files).filter((f) => re.test(files[f]));
}

/** 取出某个 job 的步骤行（job 键为 2 空格缩进） */
function jobLines(text, jobName) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp('^  ' + jobName + ':').test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [A-Za-z0-9_.-]+:/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end);
}

/** 返回问题清单（空数组=通过）；files 是「工作流文件名 → 文本」 */
function inspect(files) {
  const problems = [];
  const text = files['test.yml'];
  if (!text) return ['缺少 .github/workflows/test.yml'];
  const lines = jobLines(text, 'logic-tests');
  if (!lines) return ['缺少 logic-tests job'];

  const joined = lines.join('\n');
  if (!/run:\s*node scripts\/test-all\.mjs\b/.test(joined)) {
    problems.push('logic-tests 缺少单步 `run: node scripts/test-all.mjs`');
  }
  const perSuite = lines.filter((l) => /run:\s*node scripts\/(?:smoke-test|[A-Za-z0-9_.-]+\.test)\.mjs\b/.test(l));
  if (perSuite.length) {
    problems.push('logic-tests 仍有 ' + perSuite.length + ' 个逐套件步骤（单步覆盖会被重新切碎）');
  }
  if (!/--assert/.test(joined) || !/scripts\/bench\.mjs/.test(joined)) {
    problems.push('logic-tests 缺少 `bench.mjs --assert` 性能门禁');
  }
  if (!/matrix\.node-version == '24' \|\| matrix\.node-version == '26'/.test(joined)
    || !/matrix\.tz == 'Asia\/Shanghai'/.test(joined)) {
    problems.push('bench 步骤未限定在 Node 24/26 + Asia-Shanghai');
  }

  // a11y 必须有独立 job：只进 test-all 时，无障碍回归会被其它套件噪声掩盖；
  // 且不得误用 --mutate（变异模式预期失败，放 CI 会永远红）。
  const a11y = jobLines(text, 'a11y');
  if (!a11y) {
    problems.push('缺少 a11y job（静态无障碍门禁需独立进 CI）');
  } else {
    const a11yJoined = a11y.join('\n');
    if (!/run:\s*node scripts\/a11y\.test\.mjs\b/.test(a11yJoined)) {
      problems.push('a11y job 未运行 `node scripts/a11y.test.mjs`');
    }
    if (/--mutate\b/.test(a11yJoined)) {
      problems.push('a11y job 不得使用 --mutate（变异模式预期失败）');
    }
  }

  // 浏览器端到端必须是独立 job（ubuntu + Node 24 + headless chromium），
  // 且不得混进 logic-tests 的六格矩阵——否则「矩阵 12 格」口径会被悄悄改写。
  const e2e = jobLines(text, 'e2e');
  if (!e2e) {
    problems.push('缺少 e2e job（浏览器端到端门禁需独立进 CI）');
  } else {
    const e2eJoined = e2e.join('\n');
    if (!/runs-on:\s*ubuntu-latest\b/.test(e2eJoined)) {
      problems.push('e2e job 必须运行在 ubuntu-latest');
    }
    if (!/run:\s*node scripts\/e2e-ci\.mjs\b/.test(e2eJoined)) {
      problems.push('e2e job 未运行 `node scripts/e2e-ci.mjs`');
    }
    if (/matrix\./.test(e2eJoined)) {
      problems.push('e2e job 不得进入六格矩阵（不得引用 matrix.）');
    }
    if (!/timeout-minutes:\s*\d+/.test(e2eJoined)) {
      problems.push('e2e job 缺少 timeout-minutes（必须有超时上限）');
    }
    if (!/if:\s*always\(\)/.test(e2eJoined) || !/actions\/upload-artifact/.test(e2eJoined)) {
      problems.push('e2e job 缺少 `if: always()` 取证上传（截图 / trace）');
    }
  }

  const onDisk = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.mjs'));
  const missingOnDisk = ORDER.filter((f) => f !== 'smoke-test.mjs' && !onDisk.includes(f));
  const missingInOrder = onDisk.filter((f) => !ORDER.includes(f));
  if (missingOnDisk.length) problems.push('ORDER 含不存在的文件：' + missingOnDisk.join('、'));
  if (missingInOrder.length) problems.push('磁盘套件未进 ORDER（CI 不会跑）：' + missingInOrder.join('、'));

  // M-15：门禁覆盖面按**全部**工作流统计，且必须落在 PR/push 触发的工作流里。
  // 以前只读 test.yml：把门禁挪到只在 tag/release 触发的工作流，本地仍显示绿。
  REQUIRED_PR_GATES.forEach(([script, why]) => {
    const sites = gateSites(files, script);
    if (!sites.length) {
      problems.push('没有任何工作流运行 ' + script + '（' + why + '）');
      return;
    }
    if (!sites.some((f) => prBlocking(files[f]))) {
      problems.push(script + ' 只出现在非 PR 触发的工作流（' + sites.join('、')
        + '），合并时不会被拦住（' + why + '）');
    }
  });

  // 单步覆盖只能在 test.yml 维护；其它工作流混入逐套件步骤会把覆盖重新切碎。
  // a11y.test.mjs 例外：它在 test.yml 里另有独立 job（历史约定），不算切碎。
  Object.keys(files).filter((f) => f !== 'test.yml').forEach((f) => {
    const per = files[f].split(/\r?\n/).filter((l) => /run:\s*node scripts\/(?:smoke-test|[A-Za-z0-9_.-]+\.test)\.mjs\b/.test(l)
      && !/scripts\/a11y\.test\.mjs\b/.test(l));
    if (per.length) problems.push(f + ' 混入了 ' + per.length + ' 个逐套件步骤（单步覆盖会被切碎）');
  });

  return problems;
}

if (SELFTEST) {
  const base = readWorkflows(WORKFLOWS_DIR);
  const t = base['test.yml'] || '';
  const cases = [
    {
      name: '删除 test-all 单步',
      files: { ...base, 'test.yml': t.replace(/\n\s*- name: [^\n]*\n\s*run: node scripts\/test-all\.mjs\n/, '\n') }
    },
    {
      name: '混入逐套件步骤',
      files: {
        ...base,
        'test.yml': t.replace(/\s*run: node scripts\/test-all\.mjs\n/,
          '\n        run: node scripts/test-all.mjs\n      - name: 逐步回归\n        run: node scripts/storage.test.mjs\n')
      }
    },
    {
      name: '删除 a11y 独立 job',
      files: { ...base, 'test.yml': t.replace(/^  a11y:[\s\S]*?(?=^  [A-Za-z0-9_.-]+:)/m, '') }
    },
    {
      name: '删除 e2e 独立 job',
      files: { ...base, 'test.yml': t.replace(/^  e2e:[\s\S]*?(?=^  [A-Za-z0-9_.-]+:)/m, '') }
    },
    {
      // M-15 负控：门禁被挪到只在 release 触发的工作流里，PR 已不再被拦住。
      name: '把 check-deps 挪到仅 release 触发的工作流',
      files: {
        ...base,
        'test.yml': t.replace(/\n\s*- name: [^\n]*\n\s*run: node scripts\/check-deps\.mjs\n/, '\n'),
        'release-extra.yml': 'name: extra\non:\n  release:\n    types: [published]\njobs:\n  gate:\n'
          + '    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/check-deps.mjs\n'
      }
    },
    {
      // M-15 负控：把逐套件步骤塞进另一个工作流，覆盖被切碎。
      name: '其他工作流混入逐套件步骤',
      files: {
        ...base,
        'extra.yml': 'name: extra\non:\n  pull_request:\njobs:\n  partial:\n    runs-on: ubuntu-latest\n'
          + '    steps:\n      - run: node scripts/storage.test.mjs\n'
      }
    }
  ];
  let ok = true;
  cases.forEach((c) => {
    const found = inspect(c.files);
    const hit = found.length > 0;
    console.log('[selftest] ' + c.name + ' → ' + (hit ? '已拦截' : '未拦截（门禁失效）'));
    if (!hit) ok = false;
  });
  process.exit(ok ? 0 : 1);
}

if (!fs.existsSync(WORKFLOW)) {
  console.error('缺少 ' + path.relative(ROOT, WORKFLOW));
  process.exit(1);
}
const WORKFLOWS = readWorkflows(WORKFLOWS_DIR);
const problems = inspect(WORKFLOWS);
if (problems.length) {
  problems.forEach((p) => console.error('  ✗ ' + p));
  console.error('CI 覆盖自检失败：' + problems.length + ' 处');
  process.exit(1);
}
console.log('CI 覆盖自检通过 ✅：' + Object.keys(WORKFLOWS).length + ' 个工作流，'
  + REQUIRED_PR_GATES.length + ' 条门禁均在 PR/push 触发的工作流上；logic-tests 单步运行，ORDER '
  + ORDER.length + ' 项（冒烟 1 + 套件 ' + (ORDER.length - 1) + '），性能门禁限 Node24/26 + Asia-Shanghai，'
  + 'e2e 独立 job（Ubuntu + Node24 + 超时 + always 取证）');
