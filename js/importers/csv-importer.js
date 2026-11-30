/**
 * CSV 导入器
 * 原生状态机解析（支持引号转义、引号内换行、逗号/制表符/分号分隔、BOM、CRLF/CR/LF）
 *
 * L-16 修正：
 *   ① 引号只在「字段开头」才进入引号态——未加引号字段中间的 `"` 是普通字符
 *      （此前 `他说"你好",B` 会从中间的引号开始吞掉后面的分隔符，整行错列）；
 *   ② 分隔符探测只看「第一条记录的引号外字符」，引号内的逗号不参与计数
 *      （此前表头里有 `"甲,乙"` 就会把 TSV/分号表判成逗号表）；
 *   ③ 裸 `\r`（旧 Mac 行尾）按换行处理，不再被丢弃导致多行粘连。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  /** CSV/TSV 文本 → 二维数组 */
  function parseRows(text, delimiter) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // 去 BOM
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else {
          field += c;
        }
      } else if (c === '"' && field === '') {
        // 只有字段开头（或已关闭上一段引号后的空字段）才开启引号态
        inQuotes = true;
      } else if (c === delimiter) {
        row.push(field); field = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else {
        field += c;
      }
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  /** 引号外的分隔符计数：跳过引号包裹的内容，返回第一条记录内各候选分隔符的出现次数 */
  function countDelimiters(record) {
    const counts = { ',': 0, '\t': 0, ';': 0 };
    let inQuotes = false;
    for (let i = 0; i < record.length; i++) {
      const c = record[i];
      if (inQuotes) {
        if (c === '"') {
          if (record[i + 1] === '"') i++;
          else inQuotes = false;
        }
        continue;
      }
      if (c === '"') { inQuotes = true; continue; }
      if (c === ',' || c === '\t' || c === ';') counts[c]++;
    }
    return counts;
  }

  /** 取第一条记录（引号内的换行不算记录边界） */
  function firstRecord(text) {
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') i++;
          else inQuotes = false;
        }
        continue;
      }
      if (c === '"') { inQuotes = true; continue; }
      if (c === '\n' || c === '\r') return text.slice(0, i);
    }
    return text;
  }

  /** 依据首条记录（引号外）自动判断分隔符 */
  function detectDelimiter(text) {
    const counts = countDelimiters(firstRecord(String(text || '')));
    const commas = counts[','];
    const tabs = counts['\t'];
    const semis = counts[';'];
    if (tabs > commas && tabs >= semis) return '\t';
    if (semis > commas) return ';';
    return ',';
  }

  async function parse(input) {
    const text = input.text;
    if (!text) throw new Error('文件内容为空');
    const delimiter = detectDelimiter(text);
    const rows = parseRows(text, delimiter);
    const res = QB.Adapters.tableToQuestions(rows);
    return { questions: res.questions, warnings: res.warnings || [], format: 'csv' };
  }

  QB.CsvImporter = {
    parse: parse,
    exts: ['csv', 'tsv', 'txt'],
    parseRows: parseRows,
    detectDelimiter: detectDelimiter
  };
})(window);
