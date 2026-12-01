/**
 * 题目富文本渲染适配层（实现已抽到公共模块 @idcu/core-rich-text）
 *
 * 渲染/记号解析（上下标、\frac、\sqrt、图片占位、转义）全部来自公共模块；本层只做两件事：
 *   1. 注入 qforge 的既有形态：转义函数用 Helpers.escapeHtml，CSS 类名保持 rt-*，
 *      资产前缀保持 asset（下游只认 data-asset，见 L-19）；
 *   2. 保留不属于模块范围的业务/视图逻辑：题目对象扫描 questionAssetIds、
 *      DOM 资产绑定 hydrate（写作 IndexedDB 资产，模块不碰存储）。
 *
 * 语法（纯文本，不引入 KaTeX/Markdown）：x^{2}、a_{n}、\frac{a}{b}、\sqrt[n]{x}、
 * ![说明](asset:asXXXXXXXX-123)。花括号必须显式定界，普通文本里的 ^ 与 _ 原样显示。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  const rt = global.__idcuRichText.createRichText({
    escapeHtml: function (str) { return QB.Helpers.escapeHtml(str); },
    classes: {
      frac: 'rt-frac', num: 'rt-num', den: 'rt-den',
      sqrt: 'rt-sqrt', index: 'rt-index', radicand: 'rt-radicand',
      img: 'rt-img'
    }
  });

  /** 当前批次 blob:URL，hydrate 新一轮前统一回收，避免内存泄漏 */
  let activeUrls = [];
  function revokeActive() {
    if (typeof URL !== 'undefined' && URL.revokeObjectURL) {
      activeUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* URL 已被回收时忽略重复释放 */ } });
    }
    activeUrls = [];
  }

  /**
   * 图片占位标签的唯一生成处（L-19）。
   * 下游（分享页内嵌、水合、导出打包）只认 data-asset，不认属性顺序与自闭合写法；
   * 结构必须与公共模块 render 的产物逐字符一致（rt-img / data-asset / alt）。
   */
  function imageTag(id, alt) {
    return '<img class="rt-img" data-asset="' + id + '" alt="' + (alt == null ? '' : String(alt)) + '" />';
  }

  /**
   * 题目对象中可能含图片占位的全部文本字段（qbk 打包/孤儿清理共用）。
   * 材料题：额外扫描共享材料正文 `material`，并递归各小问 `children`（与普通题同构）。
   */
  function questionAssetIds(question) {
    if (!question) return [];
    const fields = [question.question, question.analysis, question.reference_answer, question.material];
    (question.options || []).forEach((o) => fields.push(o && o.text));
    const ids = rt.collectAssets.apply(null, fields);
    (question.children || []).forEach((child) => {
      questionAssetIds(child).forEach((id) => { if (ids.indexOf(id) < 0) ids.push(id); });
    });
    return ids;
  }

  /**
   * 视图上屏后调用：把 img.rt-img[data-asset] 与 IndexedDB 资产绑定。
   * 缺失资产替换为占位文字；每次调用回收上一轮 blob:URL。
   */
  async function hydrate(root) {
    if (!root || !QB.Assets || typeof root.querySelectorAll !== 'function') return;
    const imgs = Array.prototype.slice.call(root.querySelectorAll('img.rt-img[data-asset]'));
    if (!imgs.length) return;
    revokeActive();
    const ids = [];
    imgs.forEach((img) => { if (ids.indexOf(img.dataset.asset) < 0) ids.push(img.dataset.asset); });
    const map = await QB.Assets.getMap(ids);
    imgs.forEach((img) => {
      const rec = map.get(img.dataset.asset);
      if (!rec) {
        const span = document.createElement('span');
        span.className = 'rt-img-missing';
        span.textContent = '[' + (img.alt || '图片缺失') + ']';
        img.parentNode.replaceChild(span, img);
        return;
      }
      const url = URL.createObjectURL(new Blob([rec.bytes], { type: rec.mime || 'image/*' }));
      activeUrls.push(url);
      img.src = url;
    });
  }

  QB.RichText = {
    render: rt.render,
    toPlain: rt.toPlain,
    imageTag: imageTag,
    collectAssets: rt.collectAssets,
    questionAssetIds: questionAssetIds,
    hydrate: hydrate,
    SUP_RE: rt.SUP_RE,
    SUB_RE: rt.SUB_RE,
    ASSET_RE: rt.ASSET_RE
  };
})(window);
