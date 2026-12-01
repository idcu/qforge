import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { open, columnsFromSql, readVarint, SqliteReadError, MAGIC } from '../src/index.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../src/index.cjs');

const PAGE = 512;

/* ---------------- 手工构造最小 SQLite 文件（只为测试解析器，不依赖 node:sqlite） ---------------- */

function u16(n) { return [(n >> 8) & 255, n & 255]; }
function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }

function varint(n) {
  if (n < 0x80) return [n];
  const groups = [];
  let v = n;
  do { groups.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0);
  return groups.map((g, i) => (i === groups.length - 1 ? g : (g | 0x80)));
}

const utf8 = (s) => Array.from(Buffer.from(s, 'utf8'));
const utf16le = (s) => Array.from(Buffer.from(s, 'utf16le'));

function f64(n) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, n, false);
  return Array.from({ length: 8 }, (_, i) => dv.getUint8(i));
}

function makeRecord(serials, body) {
  const header = [];
  for (const t of serials) header.push(...varint(t));
  return [1 + header.length, ...header, ...body];
}

function makeCell(rowid, payload) {
  return [...varint(payload.length), ...varint(rowid), ...payload];
}

function writeAt(target, offset, bytes) {
  for (let i = 0; i < bytes.length; i++) target[offset + i] = bytes[i];
}

function writeFileHeader(db, { pageCount, encoding }) {
  writeAt(db, 0, [...'SQLite format 3\u0000'].map((c) => c.charCodeAt(0)));
  writeAt(db, 16, u16(PAGE));
  db[18] = 1;
  db[19] = 1;
  db[20] = 0;
  db[21] = 64;
  db[22] = 32;
  db[23] = 32;
  writeAt(db, 28, u32(pageCount));
  writeAt(db, 44, u32(4));
  writeAt(db, 56, u32(encoding));
  writeAt(db, 96, u32(3045000));
}

function packPages(pages, options) {
  const db = new Uint8Array(PAGE * pages.length);
  pages.forEach((p, i) => db.set(p, i * PAGE));
  writeFileHeader(db, { pageCount: pages.length, encoding: options.encoding });
  return db;
}

/** page 1：sqlite_master 单条 CREATE TABLE 记录 */
function masterPage({ sql, tableName, rootPage, encode }) {
  const serials = [
    13 + 2 * encode('table').length,
    13 + 2 * encode(tableName).length,
    13 + 2 * encode(tableName).length,
    2,
    13 + 2 * encode(sql).length
  ];
  const record = makeRecord(serials, [
    ...encode('table'),
    ...encode(tableName),
    ...encode(tableName),
    ...u16(rootPage),
    ...encode(sql)
  ]);
  const cell = makeCell(1, record);
  const page = new Uint8Array(PAGE);
  writeAt(page, 100, [0x0d, ...u16(0), ...u16(1), ...u16(200), 0, ...u16(200)]);
  writeAt(page, 200, cell);
  return page;
}

/** UTF-8 双页样本：t(id INTEGER PRIMARY KEY, name TEXT, score REAL, data BLOB) */
function buildUtf8Sample() {
  const sql = 'CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, score REAL, data BLOB)';
  const rows = [
    { rowid: 1, serials: [0, 23, 7, 16], body: [...utf8('alice'), ...f64(9.5), 1, 2] },
    { rowid: 2, serials: [0, 19, 7, 0], body: [...utf8('bob'), ...f64(-1)] },
    { rowid: 3, serials: [0, 0, 8, 0], body: [] }
  ];
  const cells = rows.map((r) => makeCell(r.rowid, makeRecord(r.serials, r.body)));
  const page = new Uint8Array(PAGE);
  const ptrs = [];
  let cursor = 40;
  for (const cell of cells) {
    ptrs.push(cursor);
    writeAt(page, cursor, cell);
    cursor += cell.length;
  }
  writeAt(page, 0, [0x0d, ...u16(0), ...u16(cells.length), ...u16(40), 0]);
  ptrs.forEach((p, i) => writeAt(page, 8 + i * 2, u16(p)));

  return packPages([
    masterPage({ sql, tableName: 't', rootPage: 2, encode: utf8 }),
    page
  ], { encoding: 1 });
}

/** UTF-16LE 双页样本：u(name TEXT)，一行 'ok' */
function buildUtf16Sample() {
  const sql = 'CREATE TABLE u(name TEXT)';
  const value = utf16le('ok');
  const record = makeRecord([13 + 2 * value.length], value);
  const cell = makeCell(1, record);
  const page = new Uint8Array(PAGE);
  writeAt(page, 0, [0x0d, ...u16(0), ...u16(1), ...u16(40), 0, ...u16(40)]);
  writeAt(page, 40, cell);

  return packPages([
    masterPage({ sql, tableName: 'u', rootPage: 2, encode: utf16le }),
    page
  ], { encoding: 2 });
}

/** 三页样本：o(v TEXT)，单条 600 字节 payload 触发 overflow 链 */
function buildOverflowSample() {
  const text = 'x'.repeat(597);
  const sql = 'CREATE TABLE o(v TEXT)';
  const payload = makeRecord([13 + 2 * text.length], utf8(text));
  assert.equal(payload.length, 600);

  const local = 92; // usableSize=512 时 payload=600 的 local 长度
  const cell = [...varint(payload.length), ...varint(1), ...payload.slice(0, local), ...u32(3)];
  const page2 = new Uint8Array(PAGE);
  writeAt(page2, 0, [0x0d, ...u16(0), ...u16(1), ...u16(40), 0, ...u16(40)]);
  writeAt(page2, 40, cell);

  const page3 = new Uint8Array(PAGE);
  writeAt(page3, 0, u32(0));
  writeAt(page3, 4, payload.slice(local));

  return packPages([
    masterPage({ sql, tableName: 'o', rootPage: 2, encode: utf8 }),
    page2,
    page3
  ], { encoding: 1 });
}

/* ---------------- 测试 ---------------- */

test('MAGIC 与 CJS 入口可用', () => {
  assert.equal(MAGIC, 'SQLite format 3\u0000');
  assert.equal(typeof cjs.open, 'function');
  assert.equal(cjs.SqliteReadError, SqliteReadError);
  assert.equal(cjs.MAGIC, MAGIC);
});

test('readVarint：1 字节、2 字节边界与 9 字节极限', () => {
  const one = readVarint(new Uint8Array([0x7f]), 0);
  assert.deepEqual(one, { value: 127, next: 1 });

  const two = readVarint(new Uint8Array([0x81, 0x00]), 0);
  assert.deepEqual(two, { value: 128, next: 2 });

  const nine = readVarint(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]), 0);
  assert.deepEqual(nine, { value: 2, next: 9 });

  assert.throws(() => readVarint(new Uint8Array([0x80]), 0), SqliteReadError);
});

test('columnsFromSql：普通列、表约束、注释与引号', () => {
  assert.deepEqual(
    columnsFromSql('CREATE TABLE t (a INTEGER, b TEXT, PRIMARY KEY(a,b))'),
    ['a', 'b']
  );
  assert.deepEqual(
    columnsFromSql('CREATE TABLE t (\n  a INTEGER, -- 主键\n  b TEXT /* 名字 */\n)'),
    ['a', 'b']
  );
  assert.deepEqual(
    columnsFromSql('CREATE TABLE "t" (`id` INTEGER, "name" TEXT, [score] REAL)'),
    ['id', 'name', 'score']
  );
  assert.deepEqual(
    columnsFromSql("CREATE TABLE t (a TEXT CHECK (a IN ('x','y')), b INTEGER)"),
    ['a', 'b']
  );
  assert.deepEqual(columnsFromSql('not a create statement'), []);
});

test('open：文件头、页布局与 sqlite_master', () => {
  const db = open(buildUtf8Sample());
  assert.equal(db.pageSize, 512);
  assert.equal(db.usableSize, 512);
  assert.equal(db.reservedBytes, 0);
  assert.equal(db.pageCount, 2);
  assert.equal(db.encoding, 1);
  assert.equal(db.encodingName, 'UTF-8');
  assert.deepEqual(db.freelist, { trunk: 0, count: 0 });
  assert.equal(db.hasTable('t'), true);
  assert.equal(db.hasTable('missing'), false);
  assert.equal(db.tables.t.name, 't');
  assert.equal(db.tables.t.rootPage, 2);
  assert.deepEqual(db.tables.t.columns, ['id', 'name', 'score', 'data']);
  assert.equal(db.tables.t.pkIndex, 0);
  assert.equal(db.master.length, 1);
  assert.equal(db.master[0].type, 'table');
  assert.equal(db.master[0].rootpage, 2);
});

test('readTable：NULL 主键回填、浮点、BLOB 与 __rowid', () => {
  const db = open(buildUtf8Sample());
  const rows = db.readTable('t');
  assert.equal(rows.length, 3);

  assert.equal(rows[0].id, 1);
  assert.equal(rows[0].name, 'alice');
  assert.equal(rows[0].score, 9.5);
  assert.ok(rows[0].data instanceof Uint8Array);
  assert.deepEqual(Array.from(rows[0].data), [1, 2]);
  assert.equal(rows[0].__rowid, 1);

  assert.equal(rows[1].id, 2);
  assert.equal(rows[1].name, 'bob');
  assert.equal(rows[1].score, -1);
  assert.equal(rows[1].data, null);
  assert.equal(rows[1].__rowid, 2);

  assert.equal(rows[2].id, 3);
  assert.equal(rows[2].name, null);
  assert.equal(rows[2].score, 0);
  assert.equal(rows[2].__rowid, 3);
});

test('readTable：limit、required 与缺表语义', () => {
  const db = open(buildUtf8Sample());
  assert.deepEqual(db.readTable('missing'), []);
  assert.throws(() => db.readTable('missing', { required: true }), SqliteReadError);

  const one = db.readTable('t', { limit: 1 });
  assert.equal(one.length, 1);
  assert.throws(() => db.readTable('t', { limit: 1, required: true }), SqliteReadError);
});

test('UTF-16LE 文本解码', () => {
  const db = open(buildUtf16Sample());
  assert.equal(db.encoding, 2);
  assert.equal(db.encodingName, 'UTF-16LE');
  assert.equal(db.readTable('u')[0].name, 'ok');
});

test('encoding=3 时报告 UTF-16BE', () => {
  const bytes = buildUtf8Sample();
  writeAt(bytes, 56, u32(3));
  const db = open(bytes);
  assert.equal(db.encoding, 3);
  assert.equal(db.encodingName, 'UTF-16BE');
});

test('overflow 页链：600 字节 payload 跨页读回', () => {
  const db = open(buildOverflowSample());
  assert.equal(db.pageCount, 3);
  const rows = db.readTable('o');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].v, 'x'.repeat(597));
});

test('损坏输入：短文件、错误 magic、非法页大小、损坏页类型', () => {
  assert.throws(() => open(new Uint8Array(50)), /文件过短/);
  assert.throws(() => open(new Uint8Array(100)), /文件头不是 SQLite format 3/);

  const badPage = buildUtf8Sample();
  writeAt(badPage, 16, u16(300));
  assert.throws(() => open(badPage), /非法页大小/);

  const badType = buildUtf8Sample();
  badType[PAGE] = 0x0a;
  const db = open(badType);
  assert.throws(() => db.readTable('t'), /类型非法/);
});
