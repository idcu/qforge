/**
 * DOM 增量更新对账逻辑单元测试（Node）
 * 覆盖 QB.DomPatch.plan / normalize：变化检测、新增/移除、顺序调整、去重与空区域过滤。
 * 说明：dom-patch 的 plan 不触碰 DOM，可在 Node 直接加载验证；patch 的 DOM 写入由浏览器端验证。
 * 运行：node scripts/dom-patch.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');

// 以 window 作为 global 执行 IIFE（与浏览器加载方式一致）；plan 不依赖 document
const win = {};
new Function('window', 'globalThis', fs.readFileSync(path.join(QB_DIR, 'js/modules/dom-patch.js'), 'utf8'))(win, win);
const DP = win.QB.DomPatch;

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
function deepEq(a, b, l) { eq(JSON.stringify(a), JSON.stringify(b), l); }
const R = (key, html) => ({ key: key, html: html });

section('首次渲染：全部区域为「变化」（需新建）');
{
  const p = DP.plan(null, [R('a', 'A'), R('b', 'B')]);
  deepEq(p.order, ['a', 'b'], '顺序 = 输入顺序');
  deepEq(p.changed, ['a', 'b'], '全部需重建（无上次快照）');
  deepEq(p.unchanged, [], '无未变区域');
  deepEq(p.removed, [], '无移除区域');
}

section('内容完全一致：全部「不重建」');
{
  const prev = { a: 'A', b: 'B' };
  const p = DP.plan(prev, [R('a', 'A'), R('b', 'B')]);
  deepEq(p.changed, [], '无区域需重建');
  deepEq(p.unchanged, ['a', 'b'], '全部保持原节点');
  deepEq(p.removed, [], '无移除');
}

section('单区域内容变化：仅该区域重建');
{
  const prev = { a: 'A', b: 'B', c: 'C' };
  const p = DP.plan(prev, [R('a', 'A'), R('b', 'B2'), R('c', 'C')]);
  deepEq(p.changed, ['b'], '仅 b 需重建');
  deepEq(p.unchanged, ['a', 'c'], 'a/c 不重建');
  deepEq(p.removed, [], '无移除');
}

section('新增 / 移除区域');
{
  const prev = { a: 'A', b: 'B' };
  const p = DP.plan(prev, [R('a', 'A'), R('b', 'B'), R('c', 'C')]);
  deepEq(p.changed, ['c'], '新增区域需重建（插入）');
  deepEq(p.removed, [], '无移除');

  const p2 = DP.plan(prev, [R('a', 'A')]);
  deepEq(p2.changed, [], '保留区域未变化');
  deepEq(p2.removed, ['b'], '消失区域被移除');
}

section('顺序调整：不触发重建，仅移动');
{
  const prev = { a: 'A', b: 'B' };
  const p = DP.plan(prev, [R('b', 'B'), R('a', 'A')]);
  deepEq(p.order, ['b', 'a'], '顺序随输入更新');
  deepEq(p.changed, [], '内容未变 → 不重建（交由 patch 原地移动）');
  deepEq(p.unchanged, ['b', 'a'], '两块均保持原节点');
}

section('健壮性：空区域过滤、重复 key 去重、空输入');
{
  const p = DP.plan(null, [R('a', 'A'), R('b', ''), null, R('a', 'A2')]);
  deepEq(p.order, ['a'], '空 html / 空元素被过滤，重复 key 只保留首个');
  deepEq(p.changed, ['a'], '仅保留的有效区域需重建');

  const p2 = DP.plan(null, []);
  deepEq(p2.order, [], '空输入 → 空顺序');
  deepEq(p2.changed, [], '空输入 → 无变化');
  deepEq(p2.removed, [], '空输入 → 无移除');

  const p3 = DP.plan({ a: 'A' }, []);
  deepEq(p3.removed, ['a'], '本次为空 → 上次区域全部移除');

  deepEq(DP.normalize(null), [], 'normalize(null) → 空数组');
}

section('列表场景：移除一条只影响被移除区域与计数区域');
{
  const items = [
    { k: 'k1', h: '<div class="list-item" data-region="i-k1">1</div>' },
    { k: 'k2', h: '<div class="list-item" data-region="i-k2">2</div>' },
    { k: 'k3', h: '<div class="list-item" data-region="i-k3">3</div>' }
  ];
  const regions = [{ key: 'toolbar', html: '<div class="toolbar" data-region="toolbar">T</div>' }]
    .concat(items.map((it) => R('i-' + it.k, it.h)))
    .concat([R('pager', '<div class="pager" data-region="pager">3 题</div>')]);
  const prev = {};
  regions.forEach((r) => { prev[r.key] = r.html; });

  const after = [{ key: 'toolbar', html: '<div class="toolbar" data-region="toolbar">T</div>' }]
    .concat(items.slice(1).map((it) => R('i-' + it.k, it.h)))
    .concat([R('pager', '<div class="pager" data-region="pager">2 题</div>')]);
  const p = DP.plan(prev, after);
  deepEq(p.removed, ['i-k1'], '被删条目区域移除');
  deepEq(p.changed, ['pager'], '仅计数区域需重建');
  deepEq(p.unchanged, ['toolbar', 'i-k2', 'i-k3'], '工具栏与未涉及条目保持原节点');
}

section('子区域（格级）：frame 稳定、contentOf 取帧、snapshot 快照');
{
  const card1 = { key: 'card', frame: 'F', sub: [{ key: 'n', into: 'c', html: '1' }, { key: 'cell0', into: 'g', html: '<b class="x">0</b>' }] };
  const card2 = { key: 'card', frame: 'F', sub: [{ key: 'n', into: 'c', html: '2' }, { key: 'cell0', into: 'g', html: '<b class="x">0</b>' }] };
  const card3 = { key: 'card', frame: 'F2', sub: card2.sub };
  eq(DP.contentOf(card1), 'F', 'contentOf：有 frame 取 frame（与子区域内容无关）');
  eq(DP.contentOf(R('a', 'A')), 'A', 'contentOf：无 frame 取 html');
  const p1 = DP.plan(DP.snapshot([card1]), [card2]);
  deepEq(p1.unchanged, ['card'], '帧未变 → 顶层「不重建」（子区域变化不触发整区域重建）');
  const p2 = DP.plan(DP.snapshot([card1]), [card3]);
  deepEq(p2.changed, ['card'], '帧变化 → 顶层重建');
  const s = DP.snapshot([card1, R('b', 'B')]);
  deepEq(Object.keys(s), ['card', 'b'], 'snapshot 键序与区域顺序一致');
  eq(s.card, 'F', 'snapshot 存 frame 而非 html');

  const n = DP.normalize([{ key: 'k', frame: 'F', sub: [{ key: 's', into: 'c', html: 'x' }] }]);
  eq(n.length, 1, 'normalize：仅 frame 的区域不被过滤');
  ok(n[0].sub && n[0].sub.length === 1, 'normalize：保留 sub');
  deepEq(DP.normalize([{ key: 'k2' }]), [], 'normalize：html/frame 皆空 → 过滤');
}

section('子区域分组：groupSub 按容器归组、去重、剔除不合法项');
{
  const g = DP.groupSub([
    { key: 'n', into: 'c', html: '1' },
    { key: 'a', into: 'g', html: 'A' },
    { key: 'b', into: 'g', html: 'B' },
    { key: 'a', into: 'g', html: 'A2' },
    { key: 'bad', into: 'g' },
    null
  ]);
  deepEq(Array.from(g.keys()), ['c', 'g'], '分组键序 = 首次出现顺序');
  deepEq(g.get('c').map((s) => s.key), ['n'], '单元素容器');
  deepEq(g.get('g').map((s) => s.key), ['a', 'b'], '同容器按声明顺序，重复 key 只保留首个');
  eq(DP.groupSub(null).size, 0, 'groupSub(null) → 空分组');
}

/* ---------------- patch() 的 DOM 写入（L-03） ----------------
 * patch 需要真实 document；这里给一个只建模「patch 用到的 DOM API」的极小垫片，
 * HTML 解析用显式树形夹具代替（不实现解析器），断言多根保留与整批提交。 */
function fakeDocument(htmlMap) {
  function makeNode(spec) {
    const attrs = Object.assign({}, spec.attrs || {});
    const node = {
      nodeType: 1,
      parentNode: null,
      childNodes: [],
      textContent: spec.text || '',
      getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
      setAttribute(n, v) { attrs[n] = String(v); },
      get children() { return node.childNodes.filter((c) => c.nodeType === 1); },
      get firstElementChild() { return node.childNodes.find((c) => c.nodeType === 1) || null; },
      get firstChild() { return node.childNodes[0] || null; },
      get nextSibling() {
        if (!node.parentNode) return null;
        const list = node.parentNode.childNodes;
        const i = list.indexOf(node);
        return i < 0 ? null : (list[i + 1] || null);
      },
      get nextElementSibling() {
        if (!node.parentNode) return null;
        const list = node.parentNode.childNodes;
        for (let i = list.indexOf(node) + 1; i > 0 && i < list.length; i++) {
          if (list[i].nodeType === 1) return list[i];
        }
        return null;
      },
      appendChild(c) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = node;
        node.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = ref ? node.childNodes.indexOf(ref) : -1;
        if (i < 0) node.childNodes.push(c); else node.childNodes.splice(i, 0, c);
        c.parentNode = node;
        return c;
      },
      removeChild(c) {
        const i = node.childNodes.indexOf(c);
        if (i >= 0) node.childNodes.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      replaceChild(next, old) {
        const i = node.childNodes.indexOf(old);
        if (i >= 0) node.childNodes[i] = next; else node.childNodes.push(next);
        next.parentNode = node;
        old.parentNode = null;
        return old;
      },
      querySelector(sel) {
        const m = /^\[data-sub="([^"]+)"\]$/.exec(sel);
        if (!m) return null;
        const walk = (n) => {
          for (const c of n.childNodes) {
            if (c.nodeType !== 1) continue;
            if (c.getAttribute('data-sub') === m[1]) return c;
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(node);
      }
    };
    (spec.children || []).forEach((c) => node.appendChild(makeNode(c)));
    return node;
  }
  return {
    createElement(tag) {
      if (tag !== 'template') return makeNode({ tag: tag });
      const tpl = {
        content: { childNodes: [] },
        set innerHTML(html) {
          const specs = htmlMap[html];
          if (specs === 'BOOM') throw new Error('解析失败：' + html);
          tpl.content.childNodes = (specs || []).map(makeNode);
        }
      };
      return tpl;
    }
  };
}

section('L-03：多根 region 全部保留、patch 整批提交（无半更新）');
{
  const H = {
    '<div>A</div><div>B</div>': [{ tag: 'div', text: 'A' }, { tag: 'div', text: 'B' }],
    '<div>A</div><div>B2</div>': [{ tag: 'div', text: 'A' }, { tag: 'div', text: 'B2' }],
    '<div>X</div>': [{ tag: 'div', text: 'X' }],
    '<div>X2</div>': [{ tag: 'div', text: 'X2' }],
    '<div>Y</div>': [{ tag: 'div', text: 'Y' }],
    '<div>Y2</div>': 'BOOM'
  };
  globalThis.document = fakeDocument(H);

  const root = document.createElement('div');
  const multi = [{ key: 'multi', html: '<div>A</div><div>B</div>' }];
  DP.patch(root, multi);
  eq(root.children.length, 2, '多根 region 的两个顶层节点都插入（旧实现只保留第一个）');
  eq(root.children[0].textContent + '/' + root.children[1].textContent, 'A/B', '多根按声明顺序就位');
  ok(root.children.every((el) => el.getAttribute('data-region') === 'multi'), '每个根都标记同一区域 key（供下次认领）');

  const first = root.children[0];
  DP.patch(root, [{ key: 'multi', html: '<div>A</div><div>B</div>' }]);
  ok(root.children.length === 2 && root.children[0] === first, '内容未变：多根原节点保留（不重建）');

  DP.patch(root, [{ key: 'multi', html: '<div>A</div><div>B2</div>' }]);
  eq(root.children.length, 2, '内容变化：仍是两根（不丢根）');
  eq(root.children[1].textContent, 'B2', '第二根按新内容重建');
  eq(first.parentNode, null, '旧节点已从文档移除');

  DP.patch(root, []);
  eq(root.children.length, 0, '区域消失时多根全部移除');

  // 原子性：后一个区域构建抛错 → 前面的区域一个节点都没动
  const root2 = document.createElement('div');
  DP.patch(root2, [{ key: 'ok', html: '<div>X</div>' }, { key: 'bad', html: '<div>Y</div>' }]);
  const before = root2.children[0];
  let err = null;
  try {
    DP.patch(root2, [{ key: 'ok', html: '<div>X2</div>' }, { key: 'bad', html: '<div>Y2</div>' }]);
  } catch (e) { err = e; }
  ok(!!err, '构建阶段抛错向上传播（由 render 顶层 catch 提示）');
  ok(root2.children[0] === before, '抛错时前一个区域未被替换（整批提交，无半更新）');
  eq(before.textContent, 'X', '抛错时 DOM 保持上一次渲染内容');
  eq(root2.children[1].textContent, 'Y', '抛错时后一个区域也保持原样');

  delete globalThis.document;
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('DOM 增量更新对账单元测试全部通过 ✅');
}
