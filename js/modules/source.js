/**
 * 题库来源（provenance）与网络文件导入公共层
 * - 来源记录题库数据的进入途径（local/file/paste/drop/url），与"存储后端"（local/api）是两个维度；
 * - URL 导入把远端文件作为**快照**落地：解析后与手录题同权，可离线/备份；不做双源实时同步。
 * 纯函数部分（校验/checksum/快照分派）可在 Node 测试；fetch 依赖浏览器，经 fetchLoader 注入。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  const CFG = (QB.CONFIG && QB.CONFIG.NETWORK) || {};
  const URL_LIMIT_BYTES = CFG.URL_IMPORT_MAX_BYTES || 8 * 1024 * 1024;
  const URL_TIMEOUT_MS = CFG.URL_IMPORT_TIMEOUT_MS || 15000;

  /** 二进制扩展名唯一权威在导入注册表（QB.Importers.BINARY_EXTS），此处不再重复定义 */
  function binaryExts() {
    return (QB.Importers && QB.Importers.BINARY_EXTS) || ['xlsx', 'docx', 'qbk'];
  }

  /** 来源种类 */
  const KINDS = { LOCAL: 'local', FILE: 'file', PASTE: 'paste', DROP: 'drop', URL: 'url' };

  /** 读取旧题库时补默认来源（不写迁移脚本，就地兜底） */
  function normalize(source) {
    if (!source || typeof source !== 'object') {
      return { kind: KINDS.LOCAL, uri: '', fetchedAt: 0, checksum: '', refreshable: false };
    }
    return {
      kind: source.kind || KINDS.LOCAL,
      uri: source.uri || '',
      fetchedAt: source.fetchedAt || 0,
      checksum: source.checksum || '',
      refreshable: !!source.refreshable && source.kind === KINDS.URL
    };
  }

  function makeSource(kind, extra) {
    return Object.assign(normalize(null), { kind: kind }, extra || {});
  }

  /** URL 合法性：仅 http/https，必须带扩展名以匹配注册表解析器 */
  function validateUrl(rawUrl) {
    let u;
    try { u = new URL(String(rawUrl || '').trim()); } catch (e) { return { ok: false, reason: '地址格式不正确' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, reason: '仅支持 http/https 地址' };
    }
    const ext = (u.pathname.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
    if (!QB.Importers || !QB.Importers.has(ext)) {
      return { ok: false, reason: '地址需以支持的文件结尾（json/csv/tsv/txt/quizlet/md/markdown/xlsx/docx/qbk/apkg）' };
    }
    return { ok: true, url: u, ext: ext };
  }

  /** 文本/字节 → 8 位 FNV-1a 校验和（唯一实现见 utils/fnv.js；URL 快照沿用旧格式） */
  function checksumText(text) {
    return QB.FNV.toHex(QB.FNV.hashString(text));
  }

  function checksumBytes(buf) {
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array((buf && buf.buffer) || 0);
    return QB.FNV.toHex(QB.FNV.hashBytes(bytes));
  }

  /**
   * 题库内容校验和（v3）：FNV-1a 64 位 + 版本前缀，导出写入新值。
   * 与 URL 快照 checksumText（32 位）分开：后者用于「同源文件是否变化」的本地比较，
   * 改格式会让已存来源记录全部误判为已更新。
   */
  function checksumContent(text) {
    return '3:' + QB.FNV.hashString64(text);
  }

  /**
   * 校验导入文件的内容校验和：接受 v3 新格式，也接受旧版裸 8 位 FNV-1a（v2 及更早导出）。
   * @returns {boolean}
   */
  function verifyChecksum(text, expected) {
    if (typeof expected !== 'string' || !expected) return false;
    if (expected.indexOf('3:') === 0) return checksumContent(text) === expected;
    if (/^[0-9a-f]{8}$/i.test(expected)) return checksumText(text) === expected.toLowerCase();
    return false;
  }

  /** 按块读取响应体：累计字节超上限立刻取消读取（L-06：不把整个超大文件读完才判断） */
  async function readCapped(body) {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (!step || step.done) break;
        const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value || 0);
        total += chunk.byteLength;
        if (total > URL_LIMIT_BYTES) {
          try { await reader.cancel(); } catch (e) { /* 取消失败不影响拒绝 */ }
          throw new Error('文件超过 8MB 上限（已读取 ' + (total / 1024 / 1024).toFixed(1) + ' MB 后中止）');
        }
        chunks.push(chunk);
      }
    } finally {
      try { if (reader.releaseLock) reader.releaseLock(); } catch (e) { /* 已取消/已解锁 */ }
    }
    return { chunks: chunks, bytes: total };
  }

  /** 合并分块（单块时直接复用，避免多一次拷贝） */
  function concatChunks(chunks, bytes) {
    if (chunks.length === 1 && chunks[0].byteLength === bytes) return chunks[0];
    const out = new Uint8Array(bytes);
    let at = 0;
    chunks.forEach((c) => { out.set(c, at); at += c.byteLength; });
    return out;
  }

  /** 拉取网络文件快照（默认 fetch 可注入，便于测试与替换） */
  async function fetchSnapshot(rawUrl, opts) {
    opts = opts || {};
    const checked = validateUrl(rawUrl);
    if (!checked.ok) throw new Error(checked.reason);
    const isBinary = binaryExts().indexOf(checked.ext) >= 0;
    const name = (checked.url.pathname.split('/').pop() || 'remote.' + checked.ext);
    const loader = opts.loader || ((u) => fetch(u, { redirect: 'follow' }));

    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), opts.timeout || URL_TIMEOUT_MS) : null;
    let res;
    try {
      res = await loader(checked.url.href, controller ? { signal: controller.signal } : undefined);
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '请求超时（' + (opts.timeout || URL_TIMEOUT_MS) / 1000 + 's）' :
        '网络请求失败（可能是 CORS 限制或 CSP connect-src 未放行该域；可另存文件后拖拽导入，或按 docs/DEVELOPMENT.md 把 origin 加入 CSP 白名单）：' + e.message);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res || !res.ok) throw new Error('远端返回错误：HTTP ' + (res && res.status ? res.status : '无响应'));

    // 优先用 Content-Length 预检；读取后再兜底校验
    const declared = Number(res.headers && res.headers.get && res.headers.get('content-length')) || 0;
    if (declared && declared > URL_LIMIT_BYTES) {
      throw new Error('文件超过 8MB 上限（声明 ' + Math.round(declared / 1024 / 1024) + 'MB）');
    }

    const snapshot = { name: name, ext: checked.ext, url: checked.url.href };
    // 有流式 body 就按块读：超限在读取过程中就中止；老环境/测试替身没有 body 时回退整包读
    const streamed = (res.body && typeof res.body.getReader === 'function') ? await readCapped(res.body) : null;
    if (isBinary) {
      if (streamed) {
        snapshot.arrayBuffer = concatChunks(streamed.chunks, streamed.bytes).buffer;
      } else {
        snapshot.arrayBuffer = await res.arrayBuffer();
        if (snapshot.arrayBuffer.byteLength > URL_LIMIT_BYTES) {
          throw new Error('文件超过 8MB 上限');
        }
      }
      snapshot.checksum = checksumBytes(snapshot.arrayBuffer);
    } else {
      if (streamed) {
        // Q-H03：远端文本同样不能假定 UTF-8（GBK 快照按严格 UTF-8 解码会整表乱码）
        const decoded = QB.Helpers.decodeText(concatChunks(streamed.chunks, streamed.bytes));
        snapshot.text = decoded.text;
        if (decoded.fallback) snapshot.textEncoding = decoded.encoding;
      } else if (typeof res.arrayBuffer === 'function') {
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength > URL_LIMIT_BYTES) {
          throw new Error('文件超过 8MB 上限（' + Math.round(buffer.byteLength / 1024 / 1024) + 'MB）');
        }
        const decoded = QB.Helpers.decodeText(buffer);
        snapshot.text = decoded.text;
        if (decoded.fallback) snapshot.textEncoding = decoded.encoding;
      } else {
        // 老环境/测试替身没有 arrayBuffer()：退回 res.text()（按规范即 UTF-8）
        snapshot.text = await res.text();
        let byteLen = snapshot.text.length;
        try { byteLen = new Blob([snapshot.text]).size; } catch (e) { /* 退化到字符数 */ }
        if (byteLen > URL_LIMIT_BYTES) {
          throw new Error('文件超过 8MB 上限（' + Math.round(byteLen / 1024 / 1024) + 'MB）');
        }
      }
      snapshot.checksum = checksumText(snapshot.text);
    }
    return snapshot;
  }

  QB.Source = {
    KINDS, URL_LIMIT_BYTES, URL_TIMEOUT_MS,
    normalize, makeSource, validateUrl, checksumText, checksumBytes, checksumContent, verifyChecksum, fetchSnapshot
  };
})(window);
