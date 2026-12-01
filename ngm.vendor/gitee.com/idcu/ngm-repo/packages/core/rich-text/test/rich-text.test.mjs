import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import richTextDefault, {
  createRichText, render, toPlain, collectAssets, defaultEscapeHtml
} from '../src/index.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../src/index.cjs');

const id = 'as1a2b3c4d-12345';

test('ESM / CJS 双入口一致', () => {
  for (const k of ['render', 'toPlain', 'collectAssets', 'createRichText', 'defaultEscapeHtml']) {
    assert.equal(cjs[k], richTextDefault[k]);
    assert.equal(typeof cjs[k], 'function');
  }
  assert.equal(richTextDefault.render, render);
});

test('HTML 转义与 null 安全', () => {
  assert.equal(render(null), '');
  assert.equal(render(undefined), '');
  assert.equal(render(0), '0');
  assert.equal(render('<script>x</script>'), '&lt;script&gt;x&lt;/script&gt;');
  assert.equal(render('a & b < c > d'), 'a &amp; b &lt; c &gt; d');
  assert.equal(render('"引号" \'单引号\''), '&quot;引号&quot; &#39;单引号&#39;');
  assert.equal(defaultEscapeHtml(null), '');
});

test('上标 / 下标与裸符号', () => {
  assert.equal(render('x^{2}'), 'x<sup>2</sup>');
  assert.equal(render('a_{n}'), 'a<sub>n</sub>');
  assert.equal(render('a_{n+1}^{2}'), 'a<sub>n+1</sub><sup>2</sup>');
  assert.equal(render('H_{2}O 与 E=mc^{2}'), 'H<sub>2</sub>O 与 E=mc<sup>2</sup>');
  assert.equal(render('E=mc^2 但没括号'), 'E=mc^2 但没括号');
  assert.equal(render('snake_case 命名'), 'snake_case 命名');
  assert.equal(render('^{}'), '<sup></sup>');
});

test('分式与根号（默认类名）', () => {
  assert.equal(render('\\frac{a}{b}'),
    '<span class="frac"><span class="frac-num">a</span><span class="frac-den">b</span></span>');
  assert.equal(render('\\sqrt{x}'), '<span class="sqrt"><span class="sqrt-radicand">x</span></span>');
  assert.equal(render('\\sqrt[3]{x}'),
    '<span class="sqrt"><sup class="sqrt-index">3</sup><span class="sqrt-radicand">x</span></span>');
});

test('公式递归渲染', () => {
  assert.equal(render('\\frac{x^{2}}{y_{1}}'),
    '<span class="frac"><span class="frac-num">x<sup>2</sup></span><span class="frac-den">y<sub>1</sub></span></span>');
  assert.equal(render('\\sqrt{\\frac{a}{b}}'),
    '<span class="sqrt"><span class="sqrt-radicand"><span class="frac"><span class="frac-num">a</span><span class="frac-den">b</span></span></span></span>');
});

test('未闭合或缺参数原样保留', () => {
  assert.equal(render('\\frac{a}{b 没闭合'), '\\frac{a}{b 没闭合');
  assert.equal(render('\\frac{a}'), '\\frac{a}');
  assert.equal(render('\\sqrt x'), '\\sqrt x');
  assert.equal(render('路径 C:\\temp\\frac'), '路径 C:\\temp\\frac');
});

test('公式内部转义，无注入', () => {
  assert.equal(render('\\sqrt{<script>x</script>}'),
    '<span class="sqrt"><span class="sqrt-radicand">&lt;script&gt;x&lt;/script&gt;</span></span>');
});

test('图片占位与 collectAssets', () => {
  const html = render('见图 ![](asset:' + id + ') 说明');
  assert.ok(html.indexOf('<img class="rich-img" data-asset="' + id + '"') >= 0);
  assert.ok(html.indexOf('src=') < 0);
  assert.ok(render('![电路图](asset:' + id + ')').indexOf('alt="电路图"') >= 0);
  const evil = render('![<script>](asset:' + id + ')');
  assert.ok(evil.indexOf('<script>') < 0 && evil.indexOf('&lt;script&gt;') >= 0);
  const supAlt = render('![x^{2}](asset:' + id + ')');
  assert.ok(supAlt.indexOf('<sup>', supAlt.indexOf('alt=')) < 0);
  assert.deepEqual(collectAssets(
    'a ![](asset:' + id + ')',
    '![](asset:as00000000-1)',
    '重复 ![](asset:' + id + ')'
  ), [id, 'as00000000-1']);
  assert.deepEqual(collectAssets('', null, undefined), []);
});

test('toPlain 去记号且不转义', () => {
  assert.equal(toPlain('x^{2}'), 'x2');
  assert.equal(toPlain('a_{n+1}^{2}'), 'an+12');
  assert.equal(toPlain('E=mc^2'), 'E=mc^2');
  assert.equal(toPlain('<b>x'), '<b>x');
  assert.equal(toPlain(null), '');
  assert.equal(toPlain('\\frac{a}{b}'), 'a/b');
  assert.equal(toPlain('\\sqrt{x}'), '√(x)');
  assert.equal(toPlain('\\sqrt[3]{x}'), '√[3](x)');
  assert.equal(toPlain('![](asset:' + id + ')'), '[图]');
  assert.equal(toPlain('![电路](asset:' + id + ')'), '[电路]');
});

test('注入自定义转义、类名与资产前缀', () => {
  const rt = createRichText({
    escapeHtml: (s) => String(s).replace(/</g, '‹'),
    assetPrefix: 'blob',
    classes: {
      frac: 'f', num: 'fn', den: 'fd',
      sqrt: 's', index: 'si', radicand: 'sr',
      img: 'img'
    }
  });
  assert.equal(rt.render('<b>'), '‹b>');
  assert.equal(rt.render('\\frac{a}{b}'), '<span class="f"><span class="fn">a</span><span class="fd">b</span></span>');
  assert.equal(rt.render('\\sqrt[2]{x}'), '<span class="s"><sup class="si">2</sup><span class="sr">x</span></span>');
  const html = rt.render('![](blob:as00000000-1)');
  assert.ok(html.indexOf('<img class="img" data-blob="as00000000-1"') >= 0);
  assert.deepEqual(rt.collectAssets('![](blob:as00000000-1)'), ['as00000000-1']);
  assert.deepEqual(rt.collectAssets('![](asset:as1-1)'), []);
  assert.equal(rt.assetPrefix, 'blob');
});
