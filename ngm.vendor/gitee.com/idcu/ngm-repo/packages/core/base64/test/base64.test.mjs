import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import base64Default, { createBase64, encodeBytes, decodeToBytes, toUrlSafe, fromUrlSafe } from '../src/index.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../src/index.cjs');

const utf8 = (s) => new Uint8Array(Buffer.from(s, 'utf8'));
const arr = (u8) => Array.from(u8);

test('ESM / CJS 双入口导出同一组函数', () => {
  assert.deepEqual(Object.keys(cjs).sort(), ['createBase64', 'decodeToBytes', 'encodeBytes', 'fromUrlSafe', 'toUrlSafe']);
  assert.equal(cjs.encodeBytes, encodeBytes);
  assert.equal(cjs.decodeToBytes, decodeToBytes);
  assert.equal(cjs.toUrlSafe, toUrlSafe);
  assert.equal(cjs.fromUrlSafe, fromUrlSafe);
  assert.equal(base64Default.encodeBytes, encodeBytes);
});

test('ASCII 与空输入', () => {
  assert.equal(encodeBytes(utf8('hello')), 'aGVsbG8=');
  assert.equal(encodeBytes(new Uint8Array(0)), '');
  assert.deepEqual(arr(decodeToBytes('')), []);
  assert.deepEqual(arr(decodeToBytes(null)), []);
});

test('解码容忍省略补位与空白', () => {
  assert.deepEqual(arr(decodeToBytes('aGVsbG8')), arr(utf8('hello')));
  assert.deepEqual(arr(decodeToBytes(' aGVs bG8= \n')), arr(utf8('hello')));
});

test('Unicode 字节往返（UTF-8）', () => {
  const bytes = utf8('中文😀');
  const b64 = encodeBytes(bytes);
  assert.equal(b64, Buffer.from('中文😀', 'utf8').toString('base64'));
  assert.deepEqual(arr(decodeToBytes(b64)), arr(bytes));
});

test('ArrayBuffer 与带偏移的视图', () => {
  const buf = new Uint8Array([0, 1, 2, 104, 105, 0]);
  assert.equal(encodeBytes(buf.subarray(3, 5)), 'aGk=');
  assert.equal(encodeBytes(buf.buffer), Buffer.from(buf).toString('base64'));
  const dv = new DataView(buf.buffer, 3, 2);
  assert.equal(encodeBytes(dv), 'aGk=');
});

test('非法输入抛错', () => {
  assert.throws(() => decodeToBytes('aGk$'), /Base64 含非法字符/);
  assert.throws(() => decodeToBytes('a'), /Base64 长度非法/);
  assert.throws(() => decodeToBytes('aGk==='), /Base64 含非法字符/);
});

test('非字节输入按空数组处理', () => {
  assert.equal(encodeBytes(null), '');
  assert.equal(encodeBytes(undefined), '');
  assert.equal(encodeBytes('hello'), '');
  assert.equal(encodeBytes({}), '');
});

test('URL-safe 往返', () => {
  assert.equal(encodeBytes(new Uint8Array([0xfb])), '+w==');
  assert.equal(toUrlSafe('+w=='), '-w');
  assert.equal(fromUrlSafe('-w'), '+w==');
  const bytes = utf8('中文😀/base64');
  const b64 = encodeBytes(bytes);
  const url = toUrlSafe(b64);
  assert.ok(!/[+/=]/.test(url));
  assert.deepEqual(arr(decodeToBytes(fromUrlSafe(url))), arr(bytes));
  assert.equal(fromUrlSafe(''), '');
  assert.equal(toUrlSafe(null), '');
});

test('浏览器分支（btoa/atob）与 Node 分支一致', () => {
  const browserLike = createBase64({ Buffer: null, btoa, atob });
  for (const s of ['', 'hello', '中文😀', 'x'.repeat(5000)]) {
    const bytes = utf8(s);
    const b64 = browserLike.encodeBytes(bytes);
    assert.equal(b64, encodeBytes(bytes));
    assert.deepEqual(arr(browserLike.decodeToBytes(b64)), arr(bytes));
  }
});

test('浏览器分支分块编码大输入', () => {
  const bytes = new Uint8Array(0x8000 * 3 + 7);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const browserLike = createBase64({ Buffer: null, btoa, atob });
  assert.equal(browserLike.encodeBytes(bytes), encodeBytes(bytes));
});

test('缺少原生实现时给出明确错误', () => {
  const noAtob = createBase64({ Buffer: null, btoa, atob: null });
  assert.throws(() => noAtob.decodeToBytes('aGk='), /缺少 Base64 解码能力/);
  const noBtoa = createBase64({ Buffer: null, btoa: null, atob });
  assert.throws(() => noBtoa.encodeBytes(utf8('hi')), /缺少 Base64 编码能力/);
});
