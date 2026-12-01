/**
 * 题库来源与网络导入单元测试（Node）
 * 覆盖：URL 校验、checksum、来源归一化、fetchSnapshot（注入 loader，含上限/超时）、
 * runImport 内存快照形态、快照→解析全链路。
 * 运行：node scripts/source.test.mjs
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_DIR = path.resolve(__dirname, '..');
const { QB } = await createHarness(QB_DIR);

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
const S = QB.Source;

section('URL 校验');
ok(!S.validateUrl('not a url').ok, '非法地址拒绝');
ok(!S.validateUrl('ftp://example.com/a.json').ok, '非 http(s) 协议拒绝');
ok(!S.validateUrl('javascript:alert(1)').ok, 'javascript: 拒绝');
ok(!S.validateUrl('https://example.com/noext').ok, '无扩展名拒绝');
ok(!S.validateUrl('https://example.com/a.exe').ok, '不支持扩展名拒绝');
const vj = S.validateUrl('https://example.com/dir/a.JSON?x=1');
ok(vj.ok && vj.ext === 'json', '合法 JSON（大写扩展名、带查询串）');
const vx = S.validateUrl('https://example.com/a.xlsx');
ok(vx.ok && vx.ext === 'xlsx', '合法 xlsx');

section('checksum 确定性');
eq(S.checksumText('hello'), S.checksumText('hello'), '同文本 checksum 相同');
ok(S.checksumText('hello') !== S.checksumText('hellp'), '不同文本 checksum 不同');
eq(/^[0-9a-f]{8}$/.test(S.checksumText('abc')), true, 'checksum 为 8 位十六进制');
const bytes = new Uint8Array([1, 2, 3, 4, 5]).buffer;
eq(S.checksumBytes(bytes), S.checksumBytes(new Uint8Array([1, 2, 3, 4, 5]).buffer), '字节 checksum 确定');

section('来源归一化（旧数据兼容）');
const def = S.normalize(null);
eq(def.kind, 'local', '无来源默认 local');
eq(def.refreshable, false, 'local 不可刷新');
const urlSrc = S.normalize({ kind: 'url', uri: 'https://x/a.json', fetchedAt: 1, checksum: 'ab', refreshable: true });
ok(urlSrc.refreshable && urlSrc.uri === 'https://x/a.json', 'url 来源保留可刷新');
const fakeRefresh = S.normalize({ kind: 'file', uri: 'a.csv', refreshable: true });
eq(fakeRefresh.refreshable, false, '非 url 强制 refreshable=false');

section('fetchSnapshot（注入 loader）');
{
  const text = JSON.stringify([{ type: 'judge', question: '网络题', answer: '正确' }]);
  const loader = async (url) => ({
    ok: true, status: 200,
    headers: { get: (k) => (k === 'content-length' ? String(new Blob([text]).size) : null) },
    text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer
  });
  const snap = await S.fetchSnapshot('https://example.com/q.json', { loader: loader });
  eq(snap.name, 'q.json', '快照文件名取路径末段');
  eq(snap.ext, 'json', '扩展名 json');
  eq(snap.text, text, '文本快照内容');
  ok(/^[0-9a-f]{8}$/.test(snap.checksum), '文本快照带 checksum');
}

section('大小上限 8MB');
{
  const loader = async () => ({
    ok: true, status: 200, headers: { get: (k) => (k === 'content-length' ? String(S.URL_LIMIT_BYTES + 1) : null) }
  });
  let threw = false;
  try { await S.fetchSnapshot('https://example.com/big.json', { loader: loader }); } catch (e) { threw = /8MB/.test(e.message); }
  ok(threw, 'Content-Length 超限拒绝');

  // 无 Content-Length 但实际超长（约 16MB 文本）
  const big = 'x'.repeat(S.URL_LIMIT_BYTES * 2);
  const loader2 = async () => ({
    ok: true, status: 200, headers: { get: () => null },
    text: async () => big
  });
  let threw2 = false;
  try { await S.fetchSnapshot('https://example.com/big2.json', { loader: loader2 }); } catch (e) { threw2 = /8MB/.test(e.message); }
  ok(threw2, '实际内容超限拒绝');
}

section('流式读取：8MB 上限在读满前中止（L-06）');
{
  const MB = 1024 * 1024;
  /** 分块响应体替身：按 plan 逐块给出，记录读取次数与是否被取消 */
  function makeStream(plan) {
    const state = { readCalls: 0, cancelled: false, sent: 0 };
    const body = {
      getReader() {
        return {
          async read() {
            state.readCalls++;
            if (state.cancelled || state.sent >= plan.length) return { done: true, value: undefined };
            return { done: false, value: plan[state.sent++] };
          },
          async cancel() { state.cancelled = true; },
          releaseLock() {}
        };
      }
    };
    return { body: body, state: state };
  }
  const resOf = (body, declared) => ({
    ok: true, status: 200, body: body,
    headers: { get: (k) => (k === 'content-length' ? declared : null) }
  });
  const grab = async (url, res) => {
    try { await S.fetchSnapshot(url, { loader: async () => res }); return { ok: true, msg: '' }; }
    catch (e) { return { ok: false, msg: e.message }; }
  };
  /** 成功路径的快照：异常收敛成 { error }，让后面的断言继续跑而不是整包崩掉 */
  const snapOf = async (url, res) => {
    try { return await S.fetchSnapshot(url, { loader: async () => res }); }
    catch (e) { return { error: e.message }; }
  };

  // 1) 声明超限：一个字节都不该读（上限在读取前判断）
  const s1 = makeStream([new Uint8Array(MB).fill(120), new Uint8Array(MB).fill(120)]);
  const r1 = await grab('https://example.com/declared.json', resOf(s1.body, String(S.URL_LIMIT_BYTES + 1)));
  ok(!r1.ok && /8MB/.test(r1.msg), 'Content-Length 超限直接拒绝（不读响应体）');
  eq(s1.state.readCalls, 0, '声明超限时读取次数为 0（上限在读取前判断）');

  // 2) 无 Content-Length：100MB 的流读到 8MB 就中止，不把整包读完
  const plan = Array.from({ length: 100 }, () => new Uint8Array(MB).fill(120));
  const s2 = makeStream(plan);
  const r2 = await grab('https://example.com/big-stream.json', resOf(s2.body, null));
  ok(!r2.ok && /8MB/.test(r2.msg), '无 Content-Length 时按块累计越限拒绝');
  ok(/已读取/.test(r2.msg), '错误信息说明已读取多少后中止（实测「' + r2.msg + '」）');
  ok(s2.state.cancelled, '越限后主动 cancel 响应体（不再继续下载）');
  ok(s2.state.readCalls <= 9 && s2.state.readCalls < plan.length,
    '在 8MB 附近停止（读取 ' + s2.state.readCalls + '/100 块）');

  // 3) 限内文本流：分块边界切开多字节字符也必须解码正确
  const text = '题库：中文🙂'.repeat(200);
  const encoded = new TextEncoder().encode(text);
  const textChunks = [];
  for (let i = 0; i < encoded.length; i += 7) textChunks.push(encoded.slice(i, i + 7));
  const s3 = makeStream(textChunks);
  const snap3 = await snapOf('https://example.com/split.json', resOf(s3.body, null));
  ok(snap3.text === text, '跨块多字节字符解码无误（' + textChunks.length + ' 块）');
  eq(snap3.checksum, S.checksumText(text), '流式文本 checksum 与整段文本一致');

  // 4) 限内二进制流：拼接后的字节必须与原字节一致
  const bin = new Uint8Array(3 * MB + 17);
  for (let i = 0; i < bin.length; i++) bin[i] = i % 251;
  const binChunks = [];
  for (let i = 0; i < bin.length; i += 64 * 1024) binChunks.push(bin.slice(i, i + 64 * 1024));
  const s4 = makeStream(binChunks);
  const snap4 = await snapOf('https://example.com/a.xlsx', resOf(s4.body, null));
  eq(snap4.arrayBuffer ? snap4.arrayBuffer.byteLength : -1, bin.length, '二进制流快照长度一致（' + binChunks.length + ' 块）');
  eq(snap4.checksum, S.checksumBytes(bin.buffer), '二进制流 checksum 与整段字节一致');

  // 5) 二进制流越限同样中止
  const s5 = makeStream(plan);
  const r5 = await grab('https://example.com/big.xlsx', resOf(s5.body, null));
  ok(!r5.ok && /8MB/.test(r5.msg) && s5.state.cancelled, '二进制流越限中止并 cancel');

  // 6) 没有 body 的替身走回退路径：整包读后仍要判上限
  const fallback = {
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(S.URL_LIMIT_BYTES + 1)
  };
  const r6 = await grab('https://example.com/fallback.xlsx', fallback);
  ok(!r6.ok && /8MB/.test(r6.msg), '无 body 时回退整包读，超限仍拒绝');
}

section('HTTP 错误与超时');
{
  const errLoader = async () => ({ ok: false, status: 404 });
  let threw = false;
  try { await S.fetchSnapshot('https://example.com/missing.json', { loader: errLoader }); } catch (e) { threw = /404/.test(e.message); }
  ok(threw, 'HTTP 404 抛错');

  // loader 返回 null（无响应）：不得出现 "HTTP undefined"
  const nullLoader = async () => null;
  let nullMsg = '';
  try { await S.fetchSnapshot('https://example.com/none.json', { loader: nullLoader }); } catch (e) { nullMsg = e.message; }
  ok(/无响应/.test(nullMsg) && !/undefined/.test(nullMsg), '无响应时文案为「HTTP 无响应」（回归：运算符优先级导致 undefined）');

  // 超时：loader 收到 abort signal 后按 AbortError 拒绝
  const slowLoader = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    });
  });
  let timedOut = false;
  try { await S.fetchSnapshot('https://example.com/slow.json', { loader: slowLoader, timeout: 30 }); }
  catch (e) { timedOut = /超时/.test(e.message); }
  ok(timedOut, '超时按「请求超时」提示');
}

section('快照 → runImport 全链路');
{
  const text = JSON.stringify({
    questions: [
      { type: 'single', question: '快照单选', options: [{ letter: 'A', text: '对' }, { letter: 'B', text: '错' }], answer: 'A' }
    ]
  });
  const res = await QB.Importers.runImport({ name: 'remote.json', text: text });
  eq(res.questions.length, 1, '内存文本快照解析 1 题');
  eq(res.questions[0].answer, 'A', '快照题答案正确');
  eq(res.ext, 'json', '结果带扩展名');
}

section('二进制快照分派（xlsx）');
{
  // 仅验证分派与 checksum：真实 xlsx 解析在 smoke 的 DOMParser 分支覆盖
  const buf = new Uint8Array([80, 75, 3, 4, 9, 9, 9]).buffer; // PK 开头假 zip
  const loader = async () => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => buf, text: async () => ''
  });
  const snap = await S.fetchSnapshot('https://example.com/a.xlsx', { loader: loader });
  ok(snap.arrayBuffer instanceof ArrayBuffer && snap.arrayBuffer.byteLength === 7, 'xlsx 快照为 ArrayBuffer');
  ok(/^[0-9a-f]{8}$/.test(snap.checksum), 'xlsx 快照字节 checksum');
  let threw = false;
  try { await QB.Importers.runImport({ name: 'a.xlsx', arrayBuffer: buf }); } catch (e) { threw = true; }
  ok(threw, '假 zip 解析失败被正确抛出（真实 zip 在 DOMParser 分支验证）');
}

section('Q-H03 远端文本编码：GBK 快照按 GBK 解码并标记回落');
{
  const gbk = new Uint8Array([0xD6, 0xD0, 0xCE, 0xC4]); // 「中文」的 GBK 字节
  const loader = async () => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => gbk.buffer, text: async () => ''
  });
  const snap = await S.fetchSnapshot('https://example.com/gbk.csv', { loader: loader });
  eq(snap.text, '中文', 'GBK 字节按 GBK 解码（不再整表乱码）');
  eq(snap.textEncoding, 'gbk', '快照记录回落编码，供导入结果给出可见提示');
  ok(/^[0-9a-f]{8}$/.test(snap.checksum), '解码后文本 checksum 正常生成');
  const utfLoader = async () => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => new TextEncoder().encode('中文').buffer, text: async () => ''
  });
  const utf = await S.fetchSnapshot('https://example.com/utf.csv', { loader: utfLoader });
  eq(utf.textEncoding, undefined, '合法 UTF-8 不标记回落');
  eq(utf.text, '中文', '合法 UTF-8 正常解码');
}

section('考试倒计时/刷新恢复关键接线（源码级回归）');
{
  const appSrc = fs.readFileSync(path.join(QB_DIR, 'js/app.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(QB_DIR, 'js/modules/view-router.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(QB_DIR, 'js/modules/quiz-session.js'), 'utf8');
  const uiSrc = ['js/modules/ui-renderer-dialogs.js', 'js/modules/ui-renderer-view-base.js', 'js/modules/ui-renderer-views-home.js', 'js/modules/ui-renderer-views-quiz.js', 'js/modules/ui-renderer-views-lists.js', 'js/modules/ui-renderer-views-result.js', 'js/modules/ui-renderer.js']
    .map((f) => fs.readFileSync(path.join(QB_DIR, f), 'utf8')).join('\n');
  ok(appSrc.indexOf('timerText: State.timerText') >= 0, 'app.render 向答题区传入 timerText（真实浏览器曾因此不显示倒计时）');
  ok(appSrc.indexOf("document.getElementById('quiz-timer')") >= 0, 'updateStatus 每秒更新 #quiz-timer');
  ok(uiSrc.indexOf('id="quiz-timer"') >= 0, '答题头渲染 #quiz-timer 容器');
  ok(appSrc.indexOf("addEventListener('pagehide'") >= 0 && appSrc.indexOf('ProgressSaver.flush') >= 0, 'pagehide 冲刷会话（防抖窗口内刷新不丢）');
  ok(appSrc.indexOf('engine.remainingMs') >= 0, '倒计时统一走 QuizEngine.remainingMs（旧会话回退）');
}

section('历史成绩写入字段一致性（P1-8）');
{
  const sessionSrc = fs.readFileSync(path.join(QB_DIR, 'js/modules/quiz-session.js'), 'utf8');
  const blockOf = (marker) => {
    const i = sessionSrc.indexOf(marker);
    return i < 0 ? '' : sessionSrc.slice(i, sessionSrc.indexOf('});', i));
  };
  ok(blockOf('QB.History.add({').indexOf('partial: score.partial') >= 0,
    '交卷写入历史上报 partial（与自评回写同字段）');
  ok(blockOf('QB.History.update(').indexOf('partial: score.partial') >= 0,
    '自评回写历史上报 partial（两写路径一致）');
}

section('组卷 seed 写回与恢复复用（P2-7）');
{
  const sessionSrc = fs.readFileSync(path.join(QB_DIR, 'js/modules/quiz-session.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(QB_DIR, 'js/modules/quiz-engine.js'), 'utf8');
  ok(/seed\s*=\s*Date\.now\(\)\s*%\s*2147483647/.test(sessionSrc), '新会话仍按开练时刻生成随机 seed');
  ok(sessionSrc.indexOf('composeSeed: seed') >= 0, '集训把本次 seed 交给 beginQuiz');
  ok(engineSrc.indexOf('composeSeed: this.composeSeed || 0') >= 0, 'seed 写入会话快照');
  ok(engineSrc.indexOf('this.composeSeed = Number(state.composeSeed)') >= 0, '恢复会话时读取并复用 seed');
}

section('开始弹窗参数记忆接线（源码级回归）');
{
  const appSrc = fs.readFileSync(path.join(QB_DIR, 'js/app.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(QB_DIR, 'js/modules/quiz-dialogs.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(QB_DIR, 'index.html'), 'utf8');
  ok(appSrc.indexOf('QB.StartPrefs.load(mode)') >= 0, 'openStartDialog 读取上次参数');
  ok(appSrc.indexOf('QB.StartPrefs.save(mode') >= 0, '开始成功后保存本次参数');
  ok(appSrc.indexOf("if (!State.bank) { UI.toast('请先选择题库或新建题库'") >= 0, '无题库时不打开空弹窗');
  ok(indexSrc.indexOf('js/modules/start-prefs.js') >= 0, 'index.html 加载 start-prefs.js');
}

section('P1-17 xlsx 读取行列上限（源码级回归）');
{
  const src = fs.readFileSync(path.join(QB_DIR, 'js/importers/xlsx-importer.js'), 'utf8');
  ok(src.indexOf('XLSX_MAX_ROWS') >= 0, 'readSheets 使用 CONFIG.LIMITS.XLSX_MAX_ROWS');
  ok(src.indexOf('XLSX_MAX_COLS') >= 0, 'readSheets 使用 CONFIG.LIMITS.XLSX_MAX_COLS');
  ok(src.indexOf('maxRows: Infinity') < 0, 'maxRows 不再无限制');
  ok(src.indexOf('maxCols: Infinity') < 0, 'maxCols 不再无限制');
  const L = QB.CONFIG.LIMITS;
  eq(L.XLSX_MAX_ROWS, 200000, '行上限常量');
  eq(L.XLSX_MAX_COLS, 1000, '列上限常量');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('来源与网络导入单元测试全部通过 ✅');
}
