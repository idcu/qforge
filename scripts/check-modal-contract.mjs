/**
 * 弹窗 Promise 契约门禁（P0-07 / M-07）
 *
 * 问题：`openModal(html, onMount)` 由调用方自建 Promise 时，如果不传第 3 个参数 `onClose`，
 * 用户按 Esc（app.js 全局 closeModal）后弹窗关掉了，但 Promise **永远不会 settle**，
 * 20+ 处 `await UI.confirm()` 的收尾逻辑（关表单、解锁按钮、清临时态）就此悬挂。
 *
 * 判据：凡是在 `new Promise(` 作用域内的 `openModal(` 调用，必须传第 3 个实参，
 * 且该实参不能是 `undefined` / `null` / 空串。
 * 例外：显式写 `// modal-contract: no-promise`（当前 0 处）。
 *
 * 运行：node scripts/check-modal-contract.mjs [--selftest]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELFTEST = process.argv.includes('--selftest');
const WAIVE = /modal-contract:\s*no-promise/;

/** 去注释与字符串内容（保留长度与换行，便于按行定位） */
function sanitize(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && c2 === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      out += q; i++;
      while (i < n) {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        if (src[i] === q) { out += q; i++; break; }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** 从 `(` 的索引开始，返回顶层实参文本数组 */
function topLevelArgs(code, openIdx) {
  const args = [];
  let depth = 0;
  let start = openIdx + 1;
  for (let i = openIdx; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) { args.push(code.slice(start, i)); return args; }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i));
      start = i + 1;
    }
  }
  return args;
}

/** 找出所有 `openModal(` 调用：{line, args, at} */
function modalCalls(code) {
  const out = [];
  const re = /\bopenModal\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const openIdx = code.indexOf('(', m.index);
    const line = code.slice(0, m.index).split('\n').length;
    out.push({ line: line, at: m.index, args: topLevelArgs(code, openIdx) });
  }
  return out;
}

/** 所有 `new Promise(...)` 的实参区间（含括号），用于判定调用是否真在其作用域内 */
function promiseRanges(code) {
  const out = [];
  const re = /\bnew\s+Promise\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const openIdx = code.indexOf('(', m.index);
    let depth = 0;
    let end = -1;
    for (let i = openIdx; i < code.length; i++) {
      const c = code[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end > 0) out.push([openIdx, end]);
  }
  return out;
}

/**
 * 该调用是否落在某个 `new Promise(` 的实参区间内。
 * 早期实现是「向前 60 行 grep」，把紧跟在某个 Promise 之后、但与之无关的调用误判为违规
 * （backup.js 的 openFlow 就是这种），故改为按括号配对精确取区间。
 */
function insidePromise(ranges, at) {
  return ranges.some((r) => at > r[0] && at < r[1]);
}

/** 返回违规列表 [{file, line, why}] */
export function scanFile(rel, src) {
  const code = sanitize(src);
  const lines = src.split('\n');
  const ranges = promiseRanges(code);
  const bad = [];
  modalCalls(code).forEach((call) => {
    if (!insidePromise(ranges, call.at)) return;
    if (WAIVE.test(lines[call.line - 1] || '')) return;
    const third = call.args.length >= 3 ? String(call.args[2]).trim() : '';
    if (!third || third === 'undefined' || third === 'null' || third === '\'\'' || third === '""') {
      bad.push({ file: rel, line: call.line, why: '实参 ' + call.args.length + ' 个，第 3 个（onClose）' + (third ? '为 ' + third : '缺失') });
    }
  });
  return bad;
}

/** 去注释但保留字符串内容（结构判据要认 `getElementById('modal-root')`） */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') { while (i < n && src[i] !== '\n') out += ' ', i++; continue; }
    if (c === '/' && c2 === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      out += q; i++;
      while (i < n) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] || ''); i += 2; continue; }
        if (src[i] === q) { out += src[i]; i++; break; }
        out += src[i]; i++;
      }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** 取函数体（按花括号配对），用于结构判据只扫 openModal 自身 */
function functionBody(code, sigRe) {
  const m = sigRe.exec(code);
  if (!m) return '';
  const start = code.indexOf('{', m.index);
  if (start < 0) return '';
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') { depth--; if (!depth) return code.slice(start, i + 1); }
  }
  return code.slice(start);
}

/**
 * Q-H05 结构守卫：弹窗必须是「层栈」——openModal 只能在新层节点上写 innerHTML，
 * 不得整体改写 modal-root（旧单槽实现会让嵌套弹窗销毁父弹窗 DOM 并覆盖 onClose）。
 * 行为回归由 ui-renderer.test.mjs「嵌套弹窗分层」用例覆盖；本条只保证实现形态不退回单槽。
 */
export function scanModalSlot(rel, src) {
  const code = stripComments(src);
  const body = functionBody(code, /\bfunction\s+openModal\s*\(/);
  if (!body) return [];
  const m = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*document\.getElementById\(\s*['"]modal-root['"]\s*\)/.exec(body);
  if (!m) return [];
  const re = new RegExp('\\b' + m[1] + '\\.innerHTML\\s*=');
  if (!re.test(body)) return [];
  return [{ file: rel, line: 0, why: 'openModal 直接改写 modal-root.innerHTML（单槽弹窗会销毁父弹窗）' }];
}

function walk(dir, acc) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p, acc); return; }
    if (!e.name.endsWith('.js')) return;
    acc.push(path.relative(ROOT, p).replace(/\\/g, '/'));
  });
  return acc;
}

if (SELFTEST) {
  const cases = [
    ['缺第 3 参 → 违规', 'function f(){ return new Promise((res)=>{ openModal("x", (m)=>{}); }); }', 1],
    ['第 3 参 undefined → 违规', 'function f(){ return new Promise((res)=>{ openModal("x", (m)=>{}, undefined); }); }', 1],
    ['第 3 参是函数 → 合规', 'function f(){ return new Promise((res)=>{ openModal("x", (m)=>{}, ()=>res(null)); }); }', 0],
    ['不在 Promise 内 → 忽略', 'function f(){ openModal("x", (m)=>{}); }', 0],
    ['显式豁免注释 → 忽略', 'function f(){ return new Promise((res)=>{ openModal("x", (m)=>{}); /* modal-contract: no-promise */ }); }', 0],
    ['字符串里的逗号不影响实参计数', 'function f(){ return new Promise((res)=>{ openModal("a,b,c", (m)=>{}, ()=>res(1)); }); }', 0],
    ['同为 Promise 之后的无关调用 → 忽略', 'function a(){ return new Promise((res)=>{ res(1); }); }\nfunction b(){ openModal("x", (m)=>{}); }', 0],
    ['嵌套 Promise 内 → 违规', 'function f(){ return new Promise((res)=>{ return new Promise((r2)=>{ openModal("x", (m)=>{}); }); }); }', 1]
  ];
  let ok = true;
  cases.forEach(([name, code, want]) => {
    // 豁免注释需与该行同级：把整段压成一行，行号一致
    const n = scanFile('fake.js', code).length;
    const pass = n === want;
    console.log('[selftest] ' + (pass ? '✅' : '❌') + ' ' + name + '（违规 ' + n + '，期望 ' + want + '）');
    if (!pass) ok = false;
  });
  // Q-H05：结构判据必须能区分「单槽改写 modal-root」与「新层节点 appendChild」
  const slotCases = [
    ['单槽：openModal 改写 modal-root.innerHTML → 违规',
      "function openModal(h){ const root = document.getElementById('modal-root'); root.innerHTML = '<div class=\"modal\">' + h + '</div>'; }", 1],
    ['层栈：新层写 innerHTML + appendChild → 合规',
      "function openModal(h){ const root = document.getElementById('modal-root'); const el = document.createElement('div'); el.innerHTML = h; root.appendChild(el); }", 0],
    ['注释里的旧写法不算违规',
      "/* root.innerHTML = h */ function openModal(h){ const el = document.createElement('div'); el.innerHTML = h; }", 0]
  ];
  slotCases.forEach(([name, code, want]) => {
    const n = scanModalSlot('fake.js', code).length;
    const pass = n === want;
    console.log('[selftest] ' + (pass ? '✅' : '❌') + ' ' + name + '（违规 ' + n + '，期望 ' + want + '）');
    if (!pass) ok = false;
  });
  console.log('[selftest] ' + (ok ? '弹窗契约判据可区分合规与违规' : '判据失效'));
  process.exit(ok ? 0 : 1);
}

const files = walk(path.join(ROOT, 'js'), []);
const violations = [];
const slotViolations = [];
files.forEach((rel) => {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  violations.push(...scanFile(rel, src));
  slotViolations.push(...scanModalSlot(rel, src));
});
if (violations.length) {
  console.error('弹窗 Promise 契约：' + violations.length + ' 处自建 Promise 的 openModal 没有 onClose');
  violations.forEach((v) => console.error('  ✗ ' + v.file + ':' + v.line + '  ' + v.why));
  console.error('修法：传第 3 个参数 `() => resolve(null)`，并在 settle 之前不要先 closeModal（resolve 幂等）。');
  process.exit(1);
}
if (slotViolations.length) {
  console.error('弹窗层栈契约：' + slotViolations.length + ' 处 openModal 退回单槽实现');
  slotViolations.forEach((v) => console.error('  ✗ ' + v.file + ':' + v.line + '  ' + v.why));
  console.error('修法：openModal 只在新层节点上写 innerHTML 并 appendChild；closeModal 从栈顶弹出并恢复父层。');
  process.exit(1);
}
console.log('弹窗 Promise 契约通过 ✅：扫描 ' + files.length + ' 个文件，0 处悬挂弹窗');
