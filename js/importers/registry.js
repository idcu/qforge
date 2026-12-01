/**
 * 导入器注册表（统一入口）
 * 流程：文件 → 扩展/内容嗅探 → parse → toModel(适配器) → validate → 返回预览数据
 * 落库由调用方（data-io）复用 QuestionRepo.insertMany，此处不直接写库。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});
  const TEXT_EXTS = ['json', 'csv', 'tsv', 'txt', 'md', 'markdown'];
  const BINARY_EXTS = ['xlsx', 'docx', 'qbk', 'apkg'];
  // 同一扩展可注册多个解析器（如 .txt 的 CSV 与 Quizlet），按 priority 降序 + sniff 选择
  const parserLists = {};
  function register(parser) {
    (parser.exts || []).forEach((ext) => {
      const key = String(ext).toLowerCase();
      const list = parserLists[key] || (parserLists[key] = []);
      if (list.indexOf(parser) < 0) list.push(parser);
    });
  }
  function candidates(ext) {
    return (parserLists[String(ext || '').toLowerCase()] || [])
      .slice()
      .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
  }
  function chooseParser(ext, input) {
    const list = candidates(ext);
    for (const p of list) {
      if (typeof p.sniff === 'function') {
        let ok = false;
        try { ok = !!p.sniff(input); } catch (e) { ok = false; }
        if (!ok) continue;
      }
      return p;
    }
    return null;
  }
  function extOf(fileName) {
    const m = String(fileName || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : '';
  }
  /**
   * 声明体积（R-20）：真实 File/Blob 取 size；二进制快照取 arrayBuffer.byteLength。
   * 文本快照（粘贴/URL 已各自限制）不在此口径，返回 -1 表示未知、不做预检。
   */
  function declaredBytes(file, realFile) {
    if (realFile && typeof realFile.size === 'number' && Number.isFinite(realFile.size) && realFile.size >= 0) {
      return realFile.size;
    }
    if (file && file.arrayBuffer && typeof file.arrayBuffer.byteLength === 'number' &&
        Number.isFinite(file.arrayBuffer.byteLength)) {
      return file.arrayBuffer.byteLength;
    }
    return -1;
  }
  /** 体积超限的统一失败结构（errors 优先，复用 data-io 的 .import-error 弹窗约定） */
  function sizeLimitResult(ext, name, size, limit) {
    const fmt = (QB.Quota && typeof QB.Quota.formatBytes === 'function')
      ? QB.Quota.formatBytes
      : function (n) { return Math.round((Number(n) || 0) / 1024) + ' KB'; };
    const reason = '文件「' + (name || '(未命名)') + '」体积 ' + fmt(size) + '，超过导入上限 ' + fmt(limit) +
      '（单文件 ' + Math.round(limit / (1024 * 1024)) + ' MiB）。未读取文件、未写入任何题目；' +
      '请拆分、压缩后重试，或改用网络地址导入。';
    return {
      questions: [],
      warnings: [],
      errors: [reason],
      format: ext,
      stats: { total: 0, byType: {} },
      ext: ext,
      meta: { migration: { source: 'size-limit', supported: false, reason: reason } }
    };
  }
  /** 统一读字节：文本也要先拿字节，才能做 BOM/编码探测（Q-H03） */
  function readFileBytes(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('读取文件失败：' + (reader.error && reader.error.message)));
      reader.readAsArrayBuffer(file);
    });
  }
  /**
   * 执行导入解析
   * 入参兼容三种形态（文件选择、拖拽、网络拉取的快照）：
   *   - File/Blob 对象（选文件/拖拽）→ 内部 FileReader 读取（readAsText 按 UTF-8 解码并去 BOM）
   *   - {name, file: File/Blob}
   *   - {name, text}            文本格式快照（网络导入/粘贴/测试注入）
   *   - {name, arrayBuffer}     二进制格式快照（xlsx/docx/qbk）
   * 注意：真实 File/Blob 上有 `text()`/`arrayBuffer()` 方法，必须与字符串/ArrayBuffer 快照区分开（否则会把方法当内容传下去）。
   * @returns {Promise<{questions:Array, warnings:Array, format:string, stats:Object, ext:string}>}
   */
  async function runImport(file) {
    const realFile = file && file.file ? file.file : file;
    const name = (file && file.name) || (realFile && realFile.name) || '';
    const ext = extOf(name);
    if (!candidates(ext).length) {
      throw new Error('不支持的文件类型 .' + ext + '（支持：json / csv / txt(Quizlet) / md / xlsx / docx / qbk / apkg）');
    }
    // R-20：体积预检必须在任何读取/解析之前——超限文件不构造 FileReader、不落盘
    const sizeLimit = QB.CONFIG.LIMITS.IMPORT_MAX_BYTES;
    const size = declaredBytes(file, realFile);
    if (sizeLimit > 0 && size > sizeLimit) {
      return sizeLimitResult(ext, name, size, sizeLimit);
    }
    const asBinary = BINARY_EXTS.indexOf(ext) >= 0;
    let input;
    let decodeNote = '';
    if (typeof Blob !== 'undefined' && realFile instanceof Blob) {
      // 真实 File/Blob（选文件/拖拽）：先取字节，文本按 BOM → 严格 UTF-8 → GBK 回落解码（Q-H03）
      const content = await readFileBytes(realFile);
      if (asBinary) {
        input = { arrayBuffer: content, fileName: name };
      } else {
        const decoded = QB.Helpers.decodeText(content);
        input = { text: decoded.text, fileName: name };
        if (decoded.fallback) {
          decodeNote = '文件不是合法 UTF-8，已按 ' + decoded.encoding.toUpperCase() +
            ' 解码；如预览出现乱码，请另存为 UTF-8 后重新导入';
        }
      }
    } else if (asBinary) {
      // 二进制快照：必须是 ArrayBuffer，而非 Blob 上的 arrayBuffer() 方法
      if (!file || typeof file.arrayBuffer !== 'object' || file.arrayBuffer == null) {
        throw new Error('无法识别的二进制导入入参：' + name);
      }
      input = { arrayBuffer: file.arrayBuffer, fileName: name };
    } else {
      // 文本快照（网络导入/粘贴/测试注入）
      if (!file || typeof file.text !== 'string') {
        throw new Error('无法识别的文本导入入参：' + name);
      }
      input = { text: file.text, fileName: name };
      if (file.textEncoding) {
        decodeNote = '文件不是合法 UTF-8，已按 ' + String(file.textEncoding).toUpperCase() +
          ' 解码；如预览出现乱码，请另存为 UTF-8 后重新导入';
      }
    }
    const parser = chooseParser(ext, input);
    if (!parser) throw new Error('无法识别 .' + ext + ' 的具体格式（没有解析器接受该内容）');
    // P1-12：解析阶段可能已写图片资产（qbk/docx/apkg），但结果未必落库（校验/容量/重复/取消）。
    // Assets 记账「本次新建」的 id：解析抛错当场回收，成功则随结果返回，未落库由 data-io 回收。
    // Q-M16：追踪按 token 会话化，token 经 input 透传给解析器的 put/putEntries（并发导入互不覆盖）。
    const trackable = !!(QB.Assets && typeof QB.Assets.startTracking === 'function');
    const trackToken = trackable ? QB.Assets.startTracking() : null;
    if (trackable) input.track = trackToken;
    let result;
    try {
      result = await parser.parse(input);
    } catch (e) {
      if (trackable) {
        try { await QB.Assets.endTrack(true, trackToken); } catch (e2) { /* 回收失败不掩盖解析错误 */ }
      }
      throw e;
    }
    const assetIds = trackable ? await QB.Assets.endTrack(false, trackToken) : [];
    let validated;
    try {
      validated = QB.Adapters.validateQuestions(result.questions || []);
    } catch (e) {
      for (const id of assetIds) { try { await QB.Assets.remove(id); } catch (e2) { /* 回收失败不掩盖校验错误 */ } }
      throw e;
    }
    // 解析器附加元数据（.qbk 清单/校验和）必须在此统一透传：下游 data-io 只依赖
    // result.meta.manifest 识别重复导入，各调用方不得自行再嗅解析器私有字段。
    return {
      questions: result.questions || [],
      warnings: (result.warnings || []).concat(validated.warnings || [], decodeNote ? [decodeNote] : []),
      // errors = 致命错误（材料题 <2 小问）：调用方必须整包拒绝，0 落库（C015/D5=A）
      errors: validated.errors || [],
      format: result.format || ext,
      stats: validated.stats,
      ext: ext,
      meta: result.meta || null,
      // 本次解析新建的资产 id（未落库时由 data-io 回收；导入前已存在的去重资产不在其中）
      assetIds: assetIds
    };
  }
  register(QB.JsonImporter);
  register(QB.CsvImporter);
  register(QB.MdImporter);
  register(QB.XlsxImporter);
  register(QB.DocxImporter);
  register(QB.QbkImporter);
  register(QB.AnkiImporter);
  register(QB.QuizletImporter);
  QB.Importers = {
    register,
    runImport,
    extOf,
    has: (ext) => candidates(ext).length > 0,
    supported: Object.keys(parserLists).sort(),
    TEXT_EXTS,
    BINARY_EXTS
  };
})(window);