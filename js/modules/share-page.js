/**
 * 只读分享页（自包含 HTML）
 *
 * 目标：把一个题集导出为**单个 .html 文件**，双击即可在任意浏览器阅读（题目 + 选项 + 答案 + 解析，
 * 图片以 data URL 内嵌），不依赖本应用、不发起任何网络请求、不包含可执行脚本。
 * 安全：所有文本先经 QB.RichText.render（先转义再展开公式/图片记号），标题用 escapeHtml；
 * 图片仅从本地 IndexedDB 资产读取并按内容寻址内嵌；缺失资产渲染为占位文字。
 * 复用：题集收集仍走 `QB.Exporters.collect`（本题集与题库/错题本/收藏夹同一载荷），
 * 不复制题目模型；图片 id 收集复用 `QB.RichText.questionAssetIds`（含材料正文与子问题）。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  function esc(s) { return QB.escapeHtml(s == null ? '' : String(s)); }
  /** Q-L14：data URL 的 MIME 白名单（资产 mime 来自导入内容，text/html 等声明不得原样拼进去；
   *  白名单外降级 octet-stream，浏览器按下载处理）。 */
  const SAFE_DATA_MIME = /^(image\/(png|jpe?g|gif|webp|bmp|avif|svg\+xml)|font\/(woff2?|ttf|otf)|application\/font-(woff2?|ttf|otf))$/i;
  function dataUrl(rec) {
    if (!rec || !rec.bytes) return '';
    const mime = SAFE_DATA_MIME.test(String(rec.mime || '')) ? rec.mime : 'application/octet-stream';
    // Base64 唯一实现见 utils/base64.js（C011 抽取，输出与原 bytesToBase64 逐字节一致）
    return 'data:' + mime + ';base64,' + QB.Base64.encodeBytes(rec.bytes);
  }
  // 容错解析（L-19）：只锚定 data-asset，不锚定属性顺序/自闭合写法。
  // 旧实现把 RichText 的整段输出格式写死在这里，RichText 一改属性顺序就静默漏替换，
  // 而 missing 仍按「收集到的 id 集合」算成 0，导出结果看起来一切正常。
  const IMG_TAG_RE = /<img[^>]*\sdata-asset="([^"]+)"[^>]*>/g;

  /**
   * 把 RichText 输出的图片占位替换为内嵌 data URL；缺失时降级为纯文本占位。
   * @param {Object} [stats] 可选计数器：{embedded, missing} 按**实际替换结果**累加，
   *   供 buildHTML 统计（而不是按收集到的 id 反推，避免解析失配时谎报 0 缺失）。
   */
  function embedAssets(html, assetMap, stats) {
    return String(html || '').replace(IMG_TAG_RE, function (tag, id) {
      const altMatch = /alt="([^"]*)"/.exec(tag);
      const alt = altMatch ? altMatch[1] : '';
      const url = assetMap && assetMap.get ? dataUrl(assetMap.get(id)) : '';
      if (url) {
        if (stats) stats.embedded++;
        return '<img class="rt-img" src="' + url + '" alt="' + alt + '" />';
      }
      if (stats) stats.missing++;
      return '<span class="rt-img-missing">[' + (alt || '图片缺失') + ']</span>';
    });
  }
  function answerOf(q) {
    return QB.AnswerText.answerText(q);
  }
  function answerLabel(q) {
    return q.type === 'essay' ? '参考答案' : '答案';
  }
  function renderOptions(q, embed) {
    if (!Array.isArray(q.options) || !q.options.length) return '';
    return '<div class="options">' + q.options.map((o) =>
      '<div class="option"><span class="letter">' + esc(o.letter) + '</span>' +
      '<span class="text">' + embed(QB.RichText.render(o.text || '')) + '</span></div>').join('') + '</div>';
  }
  function renderAnswer(q, embed) {
    const label = answerLabel(q);
    const body = answerOf(q);
    let html = '<div class="answer"><span class="label">' + label + '：</span>' +
      (body ? '<span class="value">' + embed(QB.RichText.render(body)) + '</span>' : '<span class="value muted">（无）</span>') + '</div>';
    if (q.analysis) html += '<div class="analysis"><span class="label">解析：</span>' + embed(QB.RichText.render(q.analysis)) + '</div>';
    return html;
  }
  function renderQuestion(q, index, embed) {
    let body = '';
    if (q.type === 'material') {
      if (q.material) body += '<div class="material"><div class="material-label">共享材料</div>' + embed(QB.RichText.render(q.material)) + '</div>';
      if (q.question) body += '<div class="stem">' + embed(QB.RichText.render(q.question)) + '</div>';
      (q.children || []).forEach((c, i) => {
        body += '<div class="child"><div class="stem"><b>（' + (i + 1) + '）</b>' + embed(QB.RichText.render(c.question || '')) + '</div>' +
          renderOptions(c, embed) + renderAnswer(c, embed) + '</div>';
      });
    } else {
      body += '<div class="stem">' + embed(QB.RichText.render(q.question || '')) + '</div>' +
        renderOptions(q, embed) + renderAnswer(q, embed);
    }
    // 批注（C012）：只读展示，随题包一起带走；材料题批注统一挂父题
    if (QB.Annotation && QB.Annotation.present(q)) {
      body += '<div class="annotation"><span class="label">批注：</span>' +
        embed(QB.RichText.render(QB.Annotation.normalize(q.annotation))) + '</div>';
    }
    const meta = [QB.typeLabel(q.type)];
    if (q.category) meta.push(q.category);
    return '<article class="q"><div class="q-head"><span class="q-no">' + (index + 1) + '.</span>' +
      '<span class="q-type">' + esc(meta.join(' · ')) + '</span></div>' + body + '</article>';
  }
  function collectIds(questions) {
    const ids = [];
    (questions || []).forEach((q) => {
      const arr = QB.RichText.questionAssetIds(q);
      arr.forEach((id) => { if (ids.indexOf(id) < 0) ids.push(id); });
    });
    return ids;
  }
  const CSS = [
    ':root{--fg:#1f2328;--muted:#6b7280;--line:#e5e7eb;--bg:#fff;--soft:#f6f8fa;--ok:#0fae6a;}',
    '*{box-sizing:border-box}',
    'body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue","PingFang SC","Microsoft YaHei",sans-serif;}',
    '.page{max-width:840px;margin:0 auto;padding:40px 24px 72px;}',
    'header{border-bottom:2px solid var(--fg);padding-bottom:18px;margin-bottom:28px;}',
    'h1{font-size:26px;margin:0 0 8px;}',
    '.sub{color:var(--muted);font-size:14px;}',
    '.q{padding:18px 0 22px;border-bottom:1px solid var(--line);break-inside:avoid;}',
    '.q-head{display:flex;gap:10px;align-items:baseline;color:var(--muted);font-size:13px;margin-bottom:8px;}',
    '.q-no{font-weight:700;color:var(--fg);}',
    '.stem{font-size:16px;margin-bottom:10px;}',
    '.material{background:var(--soft);border-left:3px solid var(--ok);padding:12px 14px;margin-bottom:12px;border-radius:4px;white-space:pre-wrap;}',
    '.material-label{font-size:12px;color:var(--muted);margin-bottom:6px;}',
    '.options{margin:8px 0 10px;}',
    '.option{display:flex;gap:10px;padding:6px 0;}',
    '.letter{font-weight:700;min-width:1.4em;}',
    '.child{padding:10px 0 4px 12px;border-left:2px dashed var(--line);margin:10px 0;}',
    '.answer{background:var(--soft);border-radius:6px;padding:10px 12px;margin:10px 0;font-size:15px;}',
    '.label{color:var(--muted);font-weight:600;}',
    '.value{font-weight:700;}',
    '.analysis{font-size:14px;color:#374151;margin-top:8px;white-space:pre-wrap;}',
    '.annotation{font-size:14px;color:#6b7280;margin-top:8px;border-left:3px solid var(--line);padding-left:10px;white-space:pre-wrap;}',
    '.muted{color:var(--muted);font-weight:400;}',
    '.rt-img{display:block;max-width:100%;margin:8px 0;border-radius:6px;}',
    '.rt-img-missing{color:var(--muted);font-size:13px;}',
    '.rt-frac{display:inline-flex;flex-direction:column;vertical-align:middle;text-align:center;margin:0 .15em;line-height:1.15;}',
    '.rt-frac>.rt-num{padding:0 .25em;}',
    '.rt-frac>.rt-den{padding:0 .25em;border-top:1px solid currentColor;}',
    '.rt-sqrt{display:inline-flex;align-items:flex-start;margin:0 .1em;}',
    '.rt-sqrt::before{content:"√";line-height:1;margin-right:-.05em;}',
    '.rt-sqrt>.rt-index{font-size:.7em;line-height:1.1;align-self:flex-start;margin-right:-.2em;}',
    '.rt-sqrt>.rt-radicand{border-top:1px solid currentColor;padding:0 .2em;}',
    'footer{margin-top:32px;color:var(--muted);font-size:12px;text-align:center;}',
    '@media print{.page{padding:0;max-width:none}.q{page-break-inside:avoid}.answer{background:#f3f4f6}}'
  ].join('');
  /**
   * 纯构建（可测试）：注入 assetMap，避免测试依赖 IndexedDB。
   * @param {{kind:string, bank:Object, entries:Array}} payload
   * @param {Map<string,{bytes:Uint8Array,mime:string}>} [assetMap]
   * @returns {{content:string, ext:string, mime:string, assetCount:number, missing:number}}
   */
  function buildHTML(payload, assetMap) {
    if (!payload || payload.kind === 'history') throw new Error('历史记录不支持分享页导出');
    const bank = payload.bank || {};
    const questions = (payload.entries || []).map((e) => e.question).filter(Boolean);
    // 计数来自实际替换结果（L-19）：解析失配时 missing 会如实变大，而不是恒 0
    const stats = { embedded: 0, missing: 0 };
    const embed = (html) => embedAssets(html, assetMap, stats);
    const title = bank.name || '题库';
    const today = new Date();
    const stamp = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const items = questions.map((q, i) => renderQuestion(q, i, embed)).join('');
    const content = '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1" />\n' +
      '<title>' + esc(title) + ' · 只读分享页</title>\n<style>' + CSS + '</style>\n</head>\n<body>\n<div class="page">\n' +
      '<header><h1>' + esc(title) + '</h1>' +
      (bank.description ? '<div class="sub">' + esc(bank.description) + '</div>' : '') +
      '<div class="sub">共 ' + questions.length + ' 题 · 导出于 ' + stamp + ' · 只读页面（无交互、无网络请求）</div></header>\n' +
      items + '\n<footer>由 淬题 qforge 导出 · 答案与解析仅供学习使用</footer>\n</div>\n</body>\n</html>';
    return {
      content: content,
      ext: 'html',
      mime: 'text/html;charset=utf-8',
      assetCount: stats.embedded,
      missing: stats.missing
    };
  }
  /** 读取本地资产后构建（导出流程使用） */
  async function build(payload) {
    const ids = collectIds((payload.entries || []).map((e) => e.question));
    let map = new Map();
    if (ids.length) map = await QB.Assets.getMap(ids);
    return buildHTML(payload, map);
  }
  QB.SharePage = { buildHTML, build, embedAssets, collectIds };
})(typeof window !== 'undefined' ? window : globalThis);
