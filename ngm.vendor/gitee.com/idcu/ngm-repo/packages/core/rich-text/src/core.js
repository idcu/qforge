/* @idcu/core-rich-text —— 轻量富文本渲染（零依赖）
 * 纯文本语法 → 安全 HTML：↑上标 x^{2}、↓下标 a_{n}、\frac{a}{b}、\sqrt[n]{x}、
 * 图片占位 ![说明](asset:id)。
 * UMD-lite：Node CJS 走 module.exports，浏览器/ESM 走 globalThis.__idcuRichText。
 * 转义函数、CSS 类名、资产 id 前缀均可通过 createRichText(options) 注入。 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.__idcuRichText = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_CLASSES = {
    frac: 'frac', num: 'frac-num', den: 'frac-den',
    sqrt: 'sqrt', index: 'sqrt-index', radicand: 'sqrt-radicand',
    img: 'rich-img'
  };

  /** 默认 HTML 转义（& < > " '） */
  function defaultEscapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** 读取配对大括号组（支持嵌套）；s[i] 必须是 '{'，不闭合返回 null */
  function readGroup(s, i) {
    if (s[i] !== '{') return null;
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}') { depth--; if (depth === 0) return { inner: s.slice(i + 1, j), end: j + 1 }; }
    }
    return null;
  }

  /** 展开公式子集 \frac{..}{..} 与 \sqrt{..} / \sqrt[n]{..}（递归处理内部） */
  function expandFormula(t, renderInner, forms) {
    let out = '';
    let i = 0;
    while (i < t.length) {
      if (t.charCodeAt(i) === 92 /* 反斜杠 */) {
        if (t.startsWith('\\frac', i)) {
          const num = readGroup(t, i + 5);
          const den = num && readGroup(t, num.end);
          if (den) { out += forms.frac(renderInner(num.inner), renderInner(den.inner)); i = den.end; continue; }
        } else if (t.startsWith('\\sqrt', i)) {
          let j = i + 5;
          let idx = '';
          if (t[j] === '[') {
            const close = t.indexOf(']', j + 1);
            if (close > j + 1) { idx = t.slice(j + 1, close); j = close + 1; }
          }
          const g = readGroup(t, j);
          if (g) { out += forms.sqrt(idx ? renderInner(idx) : '', renderInner(g.inner)); i = g.end; continue; }
        }
      }
      out += t[i];
      i++;
    }
    return out;
  }

  /** 创建一组绑定转义函数、类名与资产前缀的渲染函数 */
  function createRichText(options) {
    const o = options || {};
    const escapeHtml = typeof o.escapeHtml === 'function' ? o.escapeHtml : defaultEscapeHtml;
    const classes = Object.assign({}, DEFAULT_CLASSES, o.classes || {});
    const assetPrefix = o.assetPrefix || 'asset';
    const prefix = escapeRegExp(assetPrefix);

    const SUP_RE = /\^\{([^{}]*)\}/g;
    const SUB_RE = /_\{([^{}]*)\}/g;
    const ASSET_RE = new RegExp('!\\[([^\\]]*)\\]\\(' + prefix + ':([a-z0-9][a-z0-9-]*)\\)', 'gi');
    const ASSET_ID_RE = new RegExp(prefix + ':([a-z0-9][a-z0-9-]*)', 'gi');

    /** 公式 → HTML 片段 */
    const HTML_FORMS = {
      frac: function (n, d) {
        return '<span class="' + classes.frac + '"><span class="' + classes.num + '">' + n
          + '</span><span class="' + classes.den + '">' + d + '</span></span>';
      },
      sqrt: function (idx, rad) {
        return '<span class="' + classes.sqrt + '">'
          + (idx ? '<sup class="' + classes.index + '">' + idx + '</sup>' : '')
          + '<span class="' + classes.radicand + '">' + rad + '</span></span>';
      }
    };
    /** 公式 → 纯文本（不转义，调用方自行转义） */
    const PLAIN_FORMS = {
      frac: function (n, d) { return n + '/' + d; },
      sqrt: function (idx, rad) { return idx ? '√[' + idx + '](' + rad + ')' : '√(' + rad + ')'; }
    };

    /** 单层渲染：先展开公式（内部递归），再套用上下标与图片记号 */
    function renderInline(t) {
      return expandFormula(t, renderInline, HTML_FORMS)
        .replace(SUP_RE, function (_m, inner) { return '<sup>' + inner + '</sup>'; })
        .replace(SUB_RE, function (_m, inner) { return '<sub>' + inner + '</sub>'; })
        .replace(ASSET_RE, function (_m, alt, id) {
          // alt 属性内不允许标签（公式/上下标会产出标签），整体剥离
          const safeAlt = alt.replace(/<[^>]*>/g, '');
          return '<img class="' + classes.img + '" data-' + assetPrefix + '="' + id + '" alt="' + safeAlt + '" />';
        });
    }

    /** 文本 → 安全 HTML（图片为无 src 占位，需随后 hydrate） */
    function render(text) {
      if (text === null || text === undefined) return '';
      return renderInline(escapeHtml(String(text)));
    }

    /** 去掉富文本记号的纯文本（不转义！） */
    function toPlain(text) {
      if (text === null || text === undefined) return '';
      return expandFormula(String(text), toPlain, PLAIN_FORMS)
        .replace(ASSET_RE, function (_m, alt) { return '[' + (alt || '图') + ']'; })
        .replace(SUP_RE, '$1')
        .replace(SUB_RE, '$1');
    }

    /** 从若干文本中收集去重后的图片资产 id */
    function collectAssets() {
      const ids = [];
      const seen = new Set();
      for (let i = 0; i < arguments.length; i++) {
        const text = arguments[i];
        if (!text) continue;
        String(text).replace(ASSET_ID_RE, function (_m, id) {
          if (!seen.has(id)) { seen.add(id); ids.push(id); }
          return _m;
        });
      }
      return ids;
    }

    return {
      render, toPlain, collectAssets, escapeHtml,
      SUP_RE, SUB_RE, ASSET_RE, ASSET_ID_RE,
      classes, assetPrefix
    };
  }

  return Object.assign({ createRichText, defaultEscapeHtml }, createRichText());
});
