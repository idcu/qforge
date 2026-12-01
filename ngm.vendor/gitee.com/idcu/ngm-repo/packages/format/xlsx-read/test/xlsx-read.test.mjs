import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createXlsxReader } from '../src/index.mjs';
import * as Zip from '../../zip/src/index.mjs';
import * as XmlLite from '../../xml-lite/src/index.mjs';

const require = createRequire(import.meta.url);
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** 手工构造多工作表工作簿，用于验证 sheetFilter */
function buildWorkbook(sheets) {
  const entries = [
    {
      name: '[Content_Types].xml',
      text: XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1)
          + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
        + '</Types>'
    },
    {
      name: '_rels/.rels',
      text: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '</Relationships>'
    },
    {
      name: 'xl/workbook.xml',
      text: XML_HEAD + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
        + sheets.map((s, i) => '<sheet name="' + XmlLite.decodeEntities(s.name)
          + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('')
        + '</sheets></workbook>'
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      text: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + sheets.map((s, i) => '<Relationship Id="rId' + (i + 1)
          + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet'
          + (i + 1) + '.xml"/>').join('')
        + '</Relationships>'
    }
  ];
  sheets.forEach((s, i) => {
    const cells = s.rows.map((row, ri) => '<row r="' + (ri + 1) + '">'
      + row.map((v, ci) => '<c r="' + String.fromCharCode(65 + ci) + (ri + 1)
        + '" t="inlineStr"><is><t>' + v + '</t></is></c>').join('') + '</row>').join('');
    entries.push({
      name: 'xl/worksheets/sheet' + (i + 1) + '.xml',
      text: XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        + cells + '</sheetData></worksheet>'
    });
  });
  return Zip.build(entries);
}

test('requires injected Zip and XmlLite', () => {
  assert.throws(() => createXlsxReader(), /需要注入/);
});

test('build + readRows round trip', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = X.build([['姓名', '工时'], ['张三', 8]], '工资');
  const rows = await X.readRows(buf);
  assert.deepEqual(rows, [['姓名', '工时'], ['张三', '8']]);
});

test('colLetter and limits', () => {
  const X = createXlsxReader({ Zip, XmlLite });
  assert.equal(X.colLetter(0), 'A');
  assert.equal(X.colLetter(25), 'Z');
  assert.equal(X.colLetter(26), 'AA');
  assert.ok(X.LIMITS.maxRows > 0);
});

test('empty sheet is rejected, and allowEmpty returns []', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = X.build([], 'empty');
  await assert.rejects(() => X.readRows(buf), /为空/);
  assert.deepEqual(await X.readRows(buf, { allowEmpty: true }), []);
});

test('sheetFilter keeps plotpin business-sheet semantics', async () => {
  const X = createXlsxReader({
    Zip,
    XmlLite,
    sheetFilter: (rows) => !!rows[0] && ['编号', '对象类型', 'X', 'Y', '图层', '业务类型'].some((k) => String(rows[0][0] || '').includes(k))
  });
  const buf = buildWorkbook([
    { name: '说明', rows: [['备注'], ['x']] },
    { name: '台账', rows: [['编号', 'X'], ['O0001', '1']] }
  ]);
  const rows = await X.readRows(buf);
  assert.deepEqual(rows, [['编号', 'X'], ['O0001', '1']]);
});

test('sheetFilter falls back to the first sheet when none match', async () => {
  const X = createXlsxReader({ Zip, XmlLite, sheetFilter: () => false });
  const buf = buildWorkbook([{ name: 'A', rows: [['a']] }, { name: 'B', rows: [['b']] }]);
  assert.deepEqual(await X.readRows(buf), [['a']]);
});

test('readSheets keeps per-sheet name/path/rows, including empty sheets', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = buildWorkbook([
    { name: '说明', rows: [] },
    { name: '台账', rows: [['编号', 'X'], ['O0001', '1']] }
  ]);
  const sheets = await X.readSheets(buf);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].name, '说明');
  assert.deepEqual(sheets[0].rows, []);
  assert.equal(sheets[1].path, 'xl/worksheets/sheet2.xml');
  assert.deepEqual(sheets[1].rows, [['编号', 'X'], ['O0001', '1']]);
});

test('readSheets handles workbooks without worksheets', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = Zip.build([{ name: 'x.txt', text: 'x' }]);
  await assert.rejects(() => X.readSheets(buf), /未找到工作表/);
  assert.deepEqual(await X.readSheets(buf, { allowEmpty: true }), []);
});

test('skipOversizedSheets skips oversized sheets and reports the count', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = buildWorkbook([
    { name: '主表', rows: [['编号', 'X'], ['O1', '1']] },
    { name: '附表', rows: [['编号', 'X'], ['A', '1'], ['B', '2'], ['C', '3']] }
  ]);
  /* 默认仍抛错：跳过是显式选择，不静默丢数据 */
  await assert.rejects(() => X.readRows(buf, { maxRows: 3 }), /表格行数超过上限/);
  const rows = await X.readRows(buf, { maxRows: 3, skipOversizedSheets: true });
  assert.deepEqual(rows, [['编号', 'X'], ['O1', '1']]);
  assert.equal(rows.skippedSheets, 1);
});

test('skipOversizedSheets still fails when every sheet is oversized', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = buildWorkbook([{ name: 'S', rows: [['a'], ['b'], ['c'], ['d']] }]);
  await assert.rejects(
    () => X.readRows(buf, { maxRows: 3, skipOversizedSheets: true }),
    /所有工作表行数均超过上限/
  );
});

test('listSheets / parseSheetRows are the shared parsing primitives', async () => {
  const X = createXlsxReader({ Zip, XmlLite });
  const buf = buildWorkbook([{ name: 'S1', rows: [['a']] }]);
  const entries = await Zip.readEntries(buf);
  assert.deepEqual(X.listSheets(entries), [{ name: 'S1', path: 'xl/worksheets/sheet1.xml' }]);
  const xml = Zip.decodeUtf8(entries['xl/worksheets/sheet1.xml']);
  assert.deepEqual(X.parseSheetRows(xml, []), [['a']]);
});

test('cjs entry loads and round trips', async () => {
  const cjs = require('../src/index.cjs');
  const X = cjs.createXlsxReader({ Zip, XmlLite });
  const buf = X.build([['a', 'b'], ['1', '2']]);
  assert.deepEqual(await X.readRows(buf), [['a', 'b'], ['1', '2']]);
});

/** 单行工作表 XML（列引用可控，用于构造 r="XFD1" 这类远列单元格） */
function oneRowSheet(cells) {
  return XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetData><row r="1">' + cells + '</row></sheetData></worksheet>';
}

test('maxCols is judged by column index, so r="XFD1" no longer inflates rows to 16k cells', () => {
  const X = createXlsxReader({ Zip, XmlLite });
  /* 有值的远列单元格 → 明确报「列号超过上限」并给出单元格引用（旧实现静默把行撑成 16384 项） */
  assert.throws(
    () => X.parseSheetRows(oneRowSheet('<c r="A1" t="inlineStr"><is><t>题</t></is></c>'
      + '<c r="XFD1" t="inlineStr"><is><t>远</t></is></c>'), []),
    /列号超过上限 1000 列（单元格 XFD1）/
  );
  /* 空远列单元格（只有格式、无值）→ 跳过，不报错也不撑宽行 */
  const rows = X.parseSheetRows(oneRowSheet('<c r="A1" t="inlineStr"><is><t>题</t></is></c><c r="XFD1"/>'), []);
  assert.deepEqual(rows, [['题']]);
});

test('vendor classic script (src/vendor/xlsx.js) applies the same column-index limit', async () => {
  globalThis.Zip = Zip;
  globalThis.XmlLite = XmlLite;
  require('../src/vendor/xlsx.js');
  const Xlsx = globalThis.Xlsx;
  assert.equal(typeof Xlsx.readRows, 'function');
  const bad = Zip.build([{ name: 'xl/worksheets/sheet1.xml', text: oneRowSheet('<c r="XFD1" t="inlineStr"><is><t>远</t></is></c>') }]);
  await assert.rejects(() => Xlsx.readRows(bad), /列号超过上限/);
  const ok = Zip.build([{ name: 'xl/worksheets/sheet1.xml', text: oneRowSheet('<c r="A1" t="inlineStr"><is><t>题</t></is></c><c r="XFD1"/>') }]);
  assert.deepEqual(await Xlsx.readRows(ok), [['题']]);
});

test('vendor write-only script (src/vendor/xlsx-write.js) builds zips the reader round trips', async () => {
  globalThis.Zip = Zip;
  globalThis.XmlLite = XmlLite;
  require('../src/vendor/xlsx-write.js');
  const W = globalThis.Xlsx;
  /* 导出面只有写侧两个成员（不要与 xlsx.js 同时加载：两者都挂 global.Xlsx） */
  assert.deepEqual(Object.keys(W).sort(), ['build', 'colLetter']);
  assert.equal(W.colLetter(0), 'A');
  assert.equal(W.colLetter(27), 'AB');
  const buf = W.build([['姓名', '工时'], ['张三', 8]], '题库');
  const X = createXlsxReader({ Zip, XmlLite });
  assert.deepEqual(await X.readRows(buf), [['姓名', '工时'], ['张三', '8']]);
});
