/**
 * UI 渲染器·公共件：toast / 弹窗焦点闭环 / 确认框 / IndexedDB 回落文案。
 * 方向 C B3：从 ui-renderer.js 原样迁出（逐字节未改），逐符号挂到 QB.UIRenderer。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const esc = QB.escapeHtml;

  /* ---------------- 通用：toast / modal ---------------- */

  /**
   * Q-M19：常驻只读横幅（schema 高于当前应用 / 版本戳不可识别时由 app.js 调用）。
   * 用 sticky 内联样式，不依赖样式表；重复调用只更新文案，不叠加节点。
   * @returns {Element|null}
   */
  let readOnlyBannerEl = null;
  function showReadOnlyBanner(message) {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return null;
    if (!readOnlyBannerEl || readOnlyBannerEl.parentNode !== document.body) {
      readOnlyBannerEl = document.createElement('div');
      readOnlyBannerEl.id = 'readonly-banner';
      readOnlyBannerEl.setAttribute('role', 'status');
      readOnlyBannerEl.setAttribute('aria-live', 'polite');
      readOnlyBannerEl.setAttribute('data-readonly', '1');
      readOnlyBannerEl.style.cssText = 'position:sticky;top:0;z-index:9999;padding:8px 12px;text-align:center;' +
        'background:#fff4e5;color:#7a4b00;border-bottom:1px solid #f0c36d;font-size:13px;';
      if (typeof document.body.insertBefore === 'function') {
        document.body.insertBefore(readOnlyBannerEl, document.body.firstChild || null);
      } else {
        document.body.appendChild(readOnlyBannerEl);
      }
    }
    readOnlyBannerEl.textContent = '只读模式：' + (message || '数据版本异常') + '（本次启动不会写入任何数据）';
    return readOnlyBannerEl;
  }
  /** 当前只读横幅节点（未显示时 null）：诊断与测试用，不参与业务渲染 */
  function readOnlyBanner() { return readOnlyBannerEl; }

  function toast(message, type) {
    const wrap = document.getElementById('toast-wrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2200);
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 2600);
  }

  /**
   * 弹窗层栈（Q-H05 / R-23）：每次 openModal 压入一层独立 DOM 节点，closeModal 只关闭最上层。
   * 旧「单槽」实现第二次 openModal 会直接改写 modal-root.innerHTML 并覆盖全局 onClose：
   * 父弹窗 DOM 与钩子一起消失 → 父 Promise 永不 settle（管理弹窗内确认框/编辑器、
   * 备份内 WebDAV 弹窗、云端冲突二次确认都走这条路径）。留栈后父层 DOM 与事件处理器原样保留。
   * @type {Array<{el: Element, onClose: (() => void)|null, lastFocus: Element|null}>}
   */
  const modalLayers = [];
  let modalSeq = 0;

  function focusablesIn(modal) {
    return Array.prototype.slice.call(modal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter((el) => el.offsetParent !== null);
  }

  /** 可访问名称：优先弹窗标题（aria-labelledby），无标题时回退固定名称 */
  function applyModalLabel(root, modal) {
    const heading = modal.querySelector('h3');
    if (heading) {
      if (!heading.id) heading.id = 'modal-title-' + (++modalSeq);
      root.setAttribute('aria-labelledby', heading.id);
      root.removeAttribute('aria-label');
    } else {
      root.removeAttribute('aria-labelledby');
      root.setAttribute('aria-label', '对话框');
    }
  }

  /** Tab 焦点循环（Esc 由 app.js 全局处理；只困住当前最上层） */
  function trapTab(modal) {
    return (e) => {
      if (e.key !== 'Tab') return;
      const items = focusablesIn(modal);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
  }

  /**
   * @param {string} html 弹窗内容
   * @param {(modal: Element) => void} [onMount] 挂载后绑定按钮
   * @param {() => void} [onClose] 关闭钩子：任何方式关闭（含 Esc / 取消）都会触发一次，
   *   供调用方收口 Promise，避免「Esc 关闭后流程悬挂」。嵌套时只触发被关闭那一层的钩子。
   * @param {Element|null} [returnFocusTo] 异步流程在入口处捕获的触发元素。省略时回退：
   *   父弹窗内触发则回到该元素，否则沿用外层记录的触发元素（嵌套弹窗不丢外层入口），最后取当前焦点。
   */
  function openModal(html, onMount, onClose, returnFocusTo) {
    const root = document.getElementById('modal-root');
    const explicit = returnFocusTo && typeof returnFocusTo.focus === 'function' ? returnFocusTo : null;
    const prev = modalLayers.length ? modalLayers[modalLayers.length - 1] : null;
    const current = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    const insidePrev = !!(prev && prev.el.contains && current && prev.el.contains(current));
    const lastFocus = explicit || (prev ? (insidePrev ? current : prev.lastFocus) : current);
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = html;
    if (prev) prev.el.hidden = true;
    root.appendChild(modal);
    modalLayers.push({ el: modal, onClose: typeof onClose === 'function' ? onClose : null, lastFocus: lastFocus });
    root.hidden = false;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    applyModalLabel(root, modal);
    if (onMount) onMount(modal);
    // 焦点进入弹窗首个可操作元素（无则聚焦弹窗本体）
    const list = focusablesIn(modal);
    if (list.length) { try { list[0].focus(); } catch (e) { /* 不可聚焦时忽略 */ } }
    else if (modal.setAttribute) { modal.setAttribute('tabindex', '-1'); try { modal.focus(); } catch (e) { /* ignore */ } }
    root.onkeydown = trapTab(modal);
  }

  function closeModal() {
    const root = document.getElementById('modal-root');
    const top = modalLayers.length ? modalLayers.pop() : null;
    if (top && top.el.parentNode) top.el.parentNode.removeChild(top.el);
    const parent = modalLayers.length ? modalLayers[modalLayers.length - 1] : null;
    if (parent) {
      // 只关当前层：父弹窗 DOM 与事件处理器原样恢复，ARIA/焦点陷阱归还父层
      parent.el.hidden = false;
      applyModalLabel(root, parent.el);
      root.onkeydown = trapTab(parent.el);
    } else {
      root.hidden = true;
      root.innerHTML = '';
      root.onkeydown = null;
      root.removeAttribute('role');
      root.removeAttribute('aria-modal');
      root.removeAttribute('aria-label');
      root.removeAttribute('aria-labelledby');
    }
    // 回焦本层触发元素（父层仍打开时同样适用，不把焦点丢在已移除节点或 body）
    const lastFocus = top && top.lastFocus;
    if (lastFocus && typeof lastFocus.focus === 'function' && document.body.contains(lastFocus)) {
      try { lastFocus.focus(); } catch (e) { /* 元素已移除时忽略 */ }
    }
    const hook = top && top.onClose;
    if (hook) { try { hook(); } catch (e) { /* 关闭钩子异常不影响弹窗清理 */ } }
  }

  /**
   * 确认弹窗。多行内容用结构化 `lines`（逐行 <div>，仍逐行转义），
   * 不要传 HTML 字符串——本函数对 message 统一转义，传 HTML 会原样显示标签。
   * @param {string} message 单段文本（与 lines 二选一）
   * @param {string} confirmText
   * @param {{lines?:string[]}} [opts]
   */
  function confirmDialog(message, confirmText, opts) {
    return new Promise((resolve) => {
      const lines = opts && Array.isArray(opts.lines) ? opts.lines : null;
      const body = lines
        ? '<div class="confirm-lines">' + lines.map((l) => '<div>' + esc(l) + '</div>').join('') + '</div>'
        : '<p>' + esc(message) + '</p>';
      openModal(
        '<h3>请确认</h3>' + body +
        '<div class="modal-actions"><button class="btn btn-ghost" data-action="modal-cancel">取消</button>' +
        '<button class="btn btn-danger" data-action="modal-ok">' + esc(confirmText || '确定') + '</button></div>',
        (modal) => {
          // 先 settle 再关窗：closeModal 会触发 onClose（resolve(false)），但 promise 已定型，后到者无效
          modal.querySelector('[data-action="modal-cancel"]').onclick = () => { resolve(false); closeModal(); };
          modal.querySelector('[data-action="modal-ok"]').onclick = () => { resolve(true); closeModal(); };
        },
        // M-07：Esc 关闭也必须 settle，否则 await UI.confirm() 的收尾逻辑永远悬挂
        () => resolve(false)
      );
    });
  }

  /**
   * C007：IDB 回落可见文案（三类规范原因）。
   * 返回纯文本（调用方写 `textContent`，不经 HTML），空原因返回 ''。
   * 三条都明确写出「IndexedDB」「兼容模式」并提供重试路径，避免「空库且无提示」。
   */
  const FALLBACK_TEXT = {
    'idb-unavailable': 'IndexedDB 不可用（隐私模式或浏览器策略禁用），已切换到兼容模式（LocalStorage，容量约 5MB）。' +
      '数据仍可正常读写；退出隐私模式或允许本站存储后刷新页面可重试升级。',
    'idb-empty': 'IndexedDB 中未找到业务数据，但本地仍保留历史数据，已切换到兼容模式（LocalStorage）以保全数据。' +
      '请先导出备份；确认环境正常后刷新页面重试，或在「备份与恢复」重新启用 IndexedDB。',
    'idb-read-failed': '读取 IndexedDB 失败（可能损坏或被其他标签占用），已切换到兼容模式（LocalStorage）。' +
      '请先导出备份，关闭其他页面后刷新重试；若持续失败请保留备份并反馈。'
  };
  function fallbackBanner(reason) {
    const key = String(reason || '');
    return FALLBACK_TEXT[key] || '';
  }

  // 逐符号挂载：check-modules 的 keeps 按 `QB.UIRenderer.<sym> =` 逐个判定
  QB.UIRenderer = QB.UIRenderer || {};
  QB.UIRenderer.showReadOnlyBanner = showReadOnlyBanner;
  QB.UIRenderer.readOnlyBanner = readOnlyBanner;
  QB.UIRenderer.toast = toast;
  QB.UIRenderer.openModal = openModal;
  QB.UIRenderer.closeModal = closeModal;
  QB.UIRenderer.confirmDialog = confirmDialog;
  QB.UIRenderer.fallbackBanner = fallbackBanner;
})(window);
