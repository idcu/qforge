/**
 * 参考后端 + api 适配器端到端测试（阶段 C · 开生态）
 *
 * 覆盖：
 *   1. 后端 HTTP 层 —— scripts/serve-api.mjs 的路由/状态码/错误体/级联/原子落盘与重启持久化
 *      （`createServer({ port: 0 })` 起真实 Node HTTP 服务，用 fetch 打 HTTP）。
 *   2. 适配器 parity —— 把 `QB.CONFIG.DATA_BACKEND='api'` + `API_BASE_URL` 指向该服务，
 *      用**与 UI 相同的仓库调用面**跑一遍，断言与 local 编排逐项一致（「启用后端 UI 零改动」）。
 *
 * 运行：node scripts/api-backend.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createServer, createStore } from './serve-api.mjs';
import { CSP } from './lib/security-headers.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qforge-api-'));

let srv = await createServer({ port: 0, dataDir: tmpDir() });
let base = 'http://127.0.0.1:' + srv.port;
const req = async (method, p, body, headers) => {
  const res = await fetch(base + p, {
    method: method,
    headers: Object.assign(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}, headers || {}),
    body: body === undefined ? undefined : (body instanceof Uint8Array ? body : JSON.stringify(body))
  });
  const type = res.headers.get('content-type') || '';
  const payload = type.indexOf('application/json') === 0 ? await res.json() : await res.arrayBuffer();
  return { status: res.status, body: payload, type: type, headers: res.headers };
};

section('后端：健康检查与静态文件');
{
  const h = await req('GET', '/health');
  eq(h.status, 200, '/health 200');
  eq(h.body.backend, 'qforge-reference', 'health 标识后端');
  const idx = await req('GET', '/index.html');
  eq(idx.status, 200, '静态文件仍可服务（index.html 200）');
  ok(String(idx.type).indexOf('text/html') === 0, '静态响应 Content-Type 为 html');
  eq(idx.headers.get('content-security-policy'), CSP + "; frame-ancestors 'none'", 'HTML 响应带 CSP（含 frame-ancestors）');
  eq(idx.headers.get('x-frame-options'), 'DENY', 'HTML 响应禁止被嵌套');
  eq(idx.headers.get('x-content-type-options'), 'nosniff', 'HTML 响应带 nosniff');
  eq(idx.headers.get('referrer-policy'), 'same-origin', 'HTML 响应带 Referrer-Policy');
  const jsFile = await req('GET', '/js/app.js');
  eq(jsFile.headers.get('content-security-policy'), null, 'JS 静态响应不带 CSP');
  eq(jsFile.headers.get('x-content-type-options'), 'nosniff', 'JS 静态响应仍带 nosniff');
  const trav = await req('GET', '/..%2f..%2f..%2fetc%2fpasswd');
  eq(trav.status, 403, '路径穿越被拒绝（403）');
}

section('后端：静态服务不暴露数据目录/开发目录（P0-1）');
{
  // dataDir 故意放在静态 root 内：静态服务必须按绝对路径拒绝，而不是只靠“路径不在 root”兜底。
  const dataDirInside = fs.mkdtempSync(path.join(ROOT, '.qforge-static-'));
  const insideSrv = await createServer({ port: 0, dataDir: dataDirInside });
  const insideBase = 'http://127.0.0.1:' + insideSrv.port;
  try {
    const create = await fetch(insideBase + '/api/banks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'static-leak-check' })
    });
    eq(create.status, 201, '数据目录内创建题库成功（前提）');
    const leak = await fetch(insideBase + '/' + path.basename(dataDirInside) + '/banks.json');
    eq(leak.status, 403, 'GET 数据目录 banks.json 被拒绝（403）');
    const git = await fetch(insideBase + '/.git/config');
    eq(git.status, 403, 'GET .git/config 被拒绝（403）');
    const scripts = await fetch(insideBase + '/scripts/serve-api.mjs');
    eq(scripts.status, 403, 'GET scripts/ 开发文件被拒绝（403）');
    const changelog = await fetch(insideBase + '/CHANGELOG.internal.md');
    eq(changelog.status, 403, 'GET 内部 CHANGELOG 被拒绝（403）');
  } finally {
    await insideSrv.close();
    fs.rmSync(dataDirInside, { recursive: true, force: true });
  }
}

section('后端：CORS 显式放行（默认关闭）');
{
  const bare = await fetch(base + '/api/banks', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8777' } });
  eq(bare.status, 403, '默认不放行跨源预检（403）');
  eq(bare.headers.get('access-control-allow-origin'), null, '默认响应不含 ACAO');

  const corsSrv = await createServer({ port: 0, dataDir: tmpDir(), corsOrigin: 'http://localhost:8777' });
  const corsBase = 'http://127.0.0.1:' + corsSrv.port;
  const pre = await fetch(corsBase + '/api/banks', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8777' } });
  eq(pre.status, 204, '放行来源预检 204');
  eq(pre.headers.get('access-control-allow-origin'), 'http://localhost:8777', 'ACAO 回显放行来源');
  ok(String(pre.headers.get('access-control-allow-methods')).indexOf('PATCH') >= 0, '预检声明 PATCH 等方法');
  const get = await fetch(corsBase + '/api/banks', { headers: { Origin: 'http://localhost:8777' } });
  eq(get.status, 200, '放行来源正常 GET');
  eq(get.headers.get('access-control-allow-origin'), 'http://localhost:8777', '普通响应带 ACAO');
  const denied = await fetch(corsBase + '/api/banks', { headers: { Origin: 'http://evil.example' } });
  eq(denied.headers.get('access-control-allow-origin'), null, '未放行来源不带 ACAO');
  await corsSrv.close();
}

section('后端：按 IP 限流（默认开启，可配/可关）');
{
  const clock = { t: 0 };
  const rlSrv = await createServer({
    port: 0, dataDir: tmpDir(),
    rateLimit: { max: 2, windowMs: 1000 },
    now: () => clock.t
  });
  const rlBase = 'http://127.0.0.1:' + rlSrv.port;
  const r1 = await fetch(rlBase + '/api/banks');
  eq(r1.status, 200, '限流窗口内第 1 次请求 200');
  eq(r1.headers.get('x-ratelimit-limit'), '2', '响应带 X-RateLimit-Limit');
  eq(r1.headers.get('x-ratelimit-remaining'), '1', '第 1 次后剩余 1');
  const r2 = await fetch(rlBase + '/api/banks');
  eq(r2.status, 200, '第 2 次请求 200');
  eq(r2.headers.get('x-ratelimit-remaining'), '0', '第 2 次后剩余 0');
  const r3 = await fetch(rlBase + '/api/banks');
  eq(r3.status, 429, '超过上限 → 429');
  eq(r3.headers.get('retry-after'), '1', '429 带 Retry-After');
  eq(r3.headers.get('x-ratelimit-remaining'), '0', '429 剩余为 0');
  const r3Body = await r3.json();
  eq(r3Body.error.code, 'RATE_LIMITED', '429 错误码 RATE_LIMITED');
  eq((await fetch(rlBase + '/index.html')).status, 200, '静态文件不受限流影响');
  eq((await fetch(rlBase + '/health')).status, 200, '/health 不受限流影响');
  clock.t = 1100;
  const r4 = await fetch(rlBase + '/api/banks');
  eq(r4.status, 200, '窗口重置后恢复 200');
  eq(r4.headers.get('x-ratelimit-remaining'), '1', '新窗口剩余恢复');
  await rlSrv.close();

  // 可信代理模式：按 X-Forwarded-For 首段分桶；未开启 trustProxy 时不信任该头
  const proxySrv = await createServer({
    port: 0, dataDir: tmpDir(),
    rateLimit: { max: 1, windowMs: 60000, trustProxy: true }
  });
  const proxyBase = 'http://127.0.0.1:' + proxySrv.port;
  const ipA1 = await fetch(proxyBase + '/api/banks', { headers: { 'X-Forwarded-For': '1.1.1.1' } });
  eq(ipA1.status, 200, '代理模式：IP A 第 1 次 200');
  const ipA2 = await fetch(proxyBase + '/api/banks', { headers: { 'X-Forwarded-For': '1.1.1.1' } });
  eq(ipA2.status, 429, '代理模式：IP A 超限 429');
  const ipB = await fetch(proxyBase + '/api/banks', { headers: { 'X-Forwarded-For': '2.2.2.2' } });
  eq(ipB.status, 200, '代理模式：IP B 独立分桶 200');
  await proxySrv.close();

  // rateLimit:false 关闭限流（默认配置仍可显式关闭）
  const offSrv = await createServer({ port: 0, dataDir: tmpDir(), rateLimit: false });
  const offBase = 'http://127.0.0.1:' + offSrv.port;
  for (let i = 0; i < 3; i++) {
    eq((await fetch(offBase + '/api/banks')).status, 200, '关闭限流后第 ' + (i + 1) + ' 次仍 200');
  }
  eq((await fetch(offBase + '/api/banks')).headers.get('x-ratelimit-limit'), null, '关闭限流后不返回限流头');
  await offSrv.close();
}

section('后端：可选 Bearer 令牌鉴权');
{
  const authSrv = await createServer({ port: 0, dataDir: tmpDir(), token: 's3cr3t' });
  const authBase = 'http://127.0.0.1:' + authSrv.port;
  const deny = await fetch(authBase + '/api/banks');
  eq(deny.status, 401, '无令牌访问 /api → 401');
  eq(deny.headers.get('www-authenticate'), 'Bearer', '401 带 WWW-Authenticate: Bearer');
  const denyBody = await deny.json();
  eq(denyBody.error.code, 'UNAUTHORIZED', '401 错误码 UNAUTHORIZED');
  const wrong = await fetch(authBase + '/api/banks', { headers: { Authorization: 'Bearer nope' } });
  eq(wrong.status, 401, '错误令牌 → 401');
  const okRes = await fetch(authBase + '/api/banks', { headers: { Authorization: 'Bearer s3cr3t' } });
  eq(okRes.status, 200, '正确令牌 → 200');
  eq((await fetch(authBase + '/index.html')).status, 200, '静态文件不受令牌保护（index 200）');
  eq((await fetch(authBase + '/health')).status, 200, '/health 不受令牌保护');
  await authSrv.close();
}

section('后端：题库 CRUD 与错误体');
let bankA = null;
let bankB = null;
{
  const created = await req('POST', '/api/banks', { name: '后端库A', category: '物业' });
  eq(created.status, 201, 'POST /api/banks 201');
  bankA = created.body;
  ok(/^bank_/.test(bankA.id), '服务端生成 bank_* id');
  ok(bankA.created_at > 0 && bankA.updated_at > 0, '时间戳为毫秒数值');
  const list = await req('GET', '/api/banks');
  eq(list.body.total, 1, 'GET /api/banks total=1');
  const one = await req('GET', '/api/banks/' + bankA.id);
  eq(one.body.name, '后端库A', 'GET 单库详情');
  const patched = await req('PATCH', '/api/banks/' + bankA.id, { name: '后端库A2' });
  eq(patched.body.name, '后端库A2', 'PATCH 部分更新');
  const bankV1 = patched.body.updated_at;
  const okBase = await req('PATCH', '/api/banks/' + bankA.id, { name: '后端库A3', base_updated_at: bankV1 });
  eq(okBase.status, 200, '带匹配 base_updated_at 的题库 PATCH 成功');
  eq(okBase.body.name, '后端库A3', '匹配版本写入生效');
  ok(okBase.body.updated_at > bankV1, '题库 updated_at 单调递增');
  const srcPatch = await req('PATCH', '/api/banks/' + bankA.id, { source: { kind: 'url', uri: 'https://example.com/a.json' } });
  eq(srcPatch.status, 200, '题库 source PATCH 成功');
  eq((await req('GET', '/api/banks/' + bankA.id)).body.source.kind, 'url', '题库 source 经 API 回读（不再丢失）');
  const staleBank = await req('PATCH', '/api/banks/' + bankA.id, { name: '覆盖尝试', base_updated_at: bankV1 });
  eq(staleBank.status, 409, '过期 base_updated_at → 409');
  eq(staleBank.body.error.code, 'CONFLICT', '题库 409 错误码 CONFLICT');
  eq(staleBank.body.current.name, '后端库A3', '题库 409 返回服务端当前版本');
  eq((await req('GET', '/api/banks/' + bankA.id)).body.name, '后端库A3', '题库冲突未覆盖服务端数据');
  const missing = await req('GET', '/api/banks/nope');
  eq(missing.status, 404, '不存在题库 404');
  eq(missing.body.error.code, 'NOT_FOUND', '错误体 { error: { code } }');
  const badMethod = await req('PUT', '/api/banks');
  eq(badMethod.status, 405, '不支持的方法 405');
  bankB = (await req('POST', '/api/banks', { name: '后端库B' })).body;
}

section('后端：题目 CRUD / 批量 / 导入分支');
let qA = null;
{
  const created = await req('POST', '/api/banks/' + bankA.id + '/questions', {
    type: 'single', question: '后端题1', options: [{ letter: 'A', text: '对' }], answer: 'A', content_hash: '2:aaa'
  });
  eq(created.status, 201, 'POST 单题 201');
  qA = created.body;
  ok(/^q_/.test(qA.id), '服务端生成 q_* id');
  eq(qA.bank_id, bankA.id, '题目带 bank_id');
  const list = await req('GET', '/api/banks/' + bankA.id + '/questions');
  eq(list.body.total, 1, '分页查询 total=1');
  const pageQ = await req('GET', '/api/banks/' + bankA.id + '/questions?q=' + encodeURIComponent('后端题1'));
  eq(pageQ.body.total, 1, '关键词查询命中');
  const patched = await req('PATCH', '/api/questions/' + qA.id, { difficulty: 3 });
  eq(patched.body.difficulty, 3, 'PATCH 单题');
  // 乐观并发：base_updated_at 与当前版本一致才允许写；过期 → 409 且不覆盖对方修改
  const v1 = patched.body.updated_at;
  const ok2 = await req('PATCH', '/api/questions/' + qA.id, { difficulty: 4, base_updated_at: v1 });
  eq(ok2.status, 200, '带匹配 base_updated_at 的 PATCH 成功');
  eq(ok2.body.difficulty, 4, '匹配版本写入生效');
  ok(ok2.body.updated_at > v1, 'updated_at 单调递增');
  const stale = await req('PATCH', '/api/questions/' + qA.id, { difficulty: 5, base_updated_at: v1 });
  eq(stale.status, 409, '过期 base_updated_at → 409');
  eq(stale.body.error.code, 'CONFLICT', '409 错误码 CONFLICT');
  eq(stale.body.current.difficulty, 4, '409 返回服务端当前版本');
  eq((await req('GET', '/api/questions/' + qA.id)).body.difficulty, 4, '冲突未覆盖服务端数据');
  // batch add：同 content_hash 去重
  const batch = await req('POST', '/api/banks/' + bankA.id + '/questions/batch', {
    op: 'add',
    items: [
      { type: 'judge', question: '批量题', answer: '正确', content_hash: '2:bbb' },
      { type: 'single', question: '后端题1', options: [{ letter: 'A', text: '对' }], answer: 'A', content_hash: '2:aaa' },
      { type: 'judge', question: '   ', content_hash: '2:ccc' }
    ]
  });
  eq(batch.body.inserted, 1, 'batch add 新增 1（其余重复/空题干跳过）');
  eq(batch.body.duplicates, 1, 'batch add 去重 1');
  eq(batch.body.skipped, 1, 'batch add 空题干跳过 1');
  eq(batch.body.total, 2, 'batch add 后库内 2 题');
  // import JSON 分支
  const imported = await req('POST', '/api/banks/' + bankB.id + '/import', { questions: [{ type: 'judge', question: '导入题', answer: '正确', content_hash: '2:ddd' }], mode: 'merge' });
  eq(imported.body.inserted, 1, 'import { questions, mode } JSON 分支可用');
  // multipart 明确不支持
  const mp = await req('POST', '/api/banks/' + bankB.id + '/import', 'x', { 'Content-Type': 'multipart/form-data; boundary=x' });
  eq(mp.status, 400, 'multipart 导入 400（如实拒绝）');
  eq(mp.body.error.code, 'NOT_IMPLEMENTED', 'multipart 错误码 NOT_IMPLEMENTED');
  eq((await req('POST', '/api/banks/' + bankA.id + '/questions/batch', { op: 'nope' })).status, 400, '非法 op 400');
  eq((await req('POST', '/api/banks', undefined, { 'Content-Type': 'application/json' })).status, 201, '空体建库容错（默认名）');
}

section('后端：学习数据（错题/收藏/历史/会话）');
{
  const w1 = await req('POST', '/api/banks/' + bankA.id + '/wrong', { question_key: 'k1' });
  eq(w1.body.items.length, 1, 'wrong 记录 1 条');
  const w2 = await req('POST', '/api/banks/' + bankA.id + '/wrong', { question_key: 'k1' });
  eq(w2.body.items[0].wrong_count, 2, '同键重复记录 wrong_count+1');
  const wl = await req('GET', '/api/banks/' + bankA.id + '/wrong');
  eq(wl.body.items.length, 1, 'wrong 列表');
  await req('DELETE', '/api/banks/' + bankA.id + '/wrong/k1');
  eq((await req('GET', '/api/banks/' + bankA.id + '/wrong')).body.items.length, 0, 'wrong 单条删除');

  const t1 = await req('POST', '/api/banks/' + bankA.id + '/favorites/toggle', { question_key: 'k1' });
  eq(t1.body.added, true, 'favorites toggle 收藏');
  const t2 = await req('POST', '/api/banks/' + bankA.id + '/favorites/toggle', { question_key: 'k1' });
  eq(t2.body.added, false, 'favorites toggle 取消收藏');

  await req('POST', '/api/history', { bank_id: bankA.id, bank_name: '后端库A', total: 5, correct: 4, pending: 1, unanswered: 1, by_type: { single: { correct: 4, total: 5 } }, duration_ms: 1000 });
  const hist = await req('GET', '/api/history?bank_id=' + bankA.id);
  eq(hist.body.total, 1, 'history 按库列表');
  eq(hist.body.items[0].correct, 4, 'history 记录字段保留');
  eq(hist.body.items[0].pending, 1, 'history pending 字段保留');
  eq(hist.body.items[0].unanswered, 1, 'history unanswered 字段保留');
  const hid = hist.body.items[0].id;
  const patchedHist = await req('PATCH', '/api/history/' + hid, { score: 40, accuracy: 80, pending: 1, id: 'evil', created_at: 0 });
  eq(patchedHist.body.score, 40, 'history PATCH 更新得分');
  eq(patchedHist.body.id, hid, 'history PATCH 保留 id');
  eq(patchedHist.body.created_at, hist.body.items[0].created_at, 'history PATCH 保留 created_at');
  eq((await req('PATCH', '/api/history/missing', { score: 1 })).status, 404, 'history PATCH 不存在 404');
  await req('DELETE', '/api/history/' + hid);
  eq((await req('GET', '/api/history')).body.total, 0, 'history 单条删除');

  eq((await req('GET', '/api/session')).status, 404, '无会话 404');
  await req('PUT', '/api/session', { bankId: bankA.id, results: [] });
  eq((await req('GET', '/api/session')).body.bankId, bankA.id, 'session 存取');
  await req('DELETE', '/api/session');
  eq((await req('GET', '/api/session')).status, 404, 'session 清除');
}

section('后端：SRS（reviews / revlog / fsrs-weights）');
{
  const empty = await req('GET', '/api/banks/' + bankA.id + '/reviews');
  eq(Object.keys(empty.body.items).length, 0, 'reviews 初始为空 map');
  eq(empty.body.rev, 0, 'reviews 初始 rev=0');
  const saved = await req('PUT', '/api/banks/' + bankA.id + '/reviews', { items: { h1: { algo: 'fsrs', stability: 2.3065 } } });
  eq(saved.body.saved, 1, 'reviews 整表 upsert');
  eq(saved.body.rev, 1, 'reviews PUT 返回递增 rev');
  eq((await req('GET', '/api/banks/' + bankA.id + '/reviews')).body.items.h1.stability, 2.3065, 'reviews 回读');
  const baseOk = await req('PUT', '/api/banks/' + bankA.id + '/reviews', {
    items: { h1: { algo: 'fsrs', stability: 2.5 } }, base_rev: 1
  });
  eq(baseOk.body.rev, 2, '带匹配 base_rev 的 reviews PUT 成功');
  const staleReviews = await req('PUT', '/api/banks/' + bankA.id + '/reviews', {
    items: { h2: { algo: 'fsrs', stability: 9 } }, base_rev: 1
  });
  eq(staleReviews.status, 409, '过期 base_rev → 409');
  eq(staleReviews.body.error.code, 'CONFLICT', 'reviews 409 错误码 CONFLICT');
  eq(staleReviews.body.current.h1.stability, 2.5, 'reviews 409 返回服务端当前 map');
  eq((await req('GET', '/api/banks/' + bankA.id + '/reviews')).body.items.h1.stability, 2.5, 'reviews 冲突未覆盖服务端');
  await req('DELETE', '/api/banks/' + bankA.id + '/reviews');
  eq(Object.keys((await req('GET', '/api/banks/' + bankA.id + '/reviews')).body.items).length, 0, 'reviews 整表清除');

  const ap = await req('POST', '/api/revlog', { items: [{ t: 100, h: 'h1', r: 3, b: bankA.id }, { h: 'h2', r: 1 }] });
  eq(ap.body.saved, 2, 'revlog 追加 2 条');
  eq(ap.body.items[0].t, 100, 'revlog 显式 t 保留');
  ok(ap.body.items[0].id && typeof ap.body.items[1].t === 'number', 'revlog 自动补 id/时间戳');
  eq(ap.body.items[0].b, bankA.id, 'revlog 题库归属保留');
  eq((await req('GET', '/api/revlog')).body.total, 2, 'revlog 列表');

  eq((await req('GET', '/api/fsrs-weights')).body.global, null, 'weights 初始 global=null');
  await req('PUT', '/api/fsrs-weights', { global: { w: [1, 2], trainedAt: 1 }, banks: { [bankA.id]: { w: [3], trainedAt: 2 } } });
  eq((await req('GET', '/api/fsrs-weights')).body.banks[bankA.id].w[0], 3, 'weights 按库 preset 存取');
  await req('DELETE', '/api/fsrs-weights/' + bankA.id);
  eq(Object.keys((await req('GET', '/api/fsrs-weights')).body.banks).length, 0, 'weights 删 preset');
  await req('DELETE', '/api/fsrs-weights/global');
  eq((await req('GET', '/api/fsrs-weights')).body.global, null, 'weights 删全局');
}

section('后端：备份 export/import');
{
  await req('POST', '/api/banks/' + bankB.id + '/wrong', { question_key: 'bk1' });
  const exported = await req('GET', '/api/backup');
  ok(exported.body.data && exported.body.data.banks.length >= 2, 'export 返回全量载荷');
  eq(exported.body.data.questions[bankB.id].length, 1, '载荷含题库题目（导入题）');
  const before = exported.body.data;
  // merge：只覆盖提供的段
  await req('POST', '/api/backup?mode=merge', { data: { weights: { global: { w: [9] }, banks: {} } } });
  eq((await req('GET', '/api/fsrs-weights')).body.global.w[0], 9, 'merge 覆盖 weights');
  eq((await req('GET', '/api/banks')).body.total, before.banks.length, 'merge 保留其余数据');
  // replace：整体替换
  const oneBank = before.banks.filter((b) => b.id === bankA.id);
  const rep = await req('POST', '/api/backup?mode=replace', {
    data: { banks: oneBank, questions: { [bankA.id]: before.questions[bankA.id] }, progress: {}, history: [], session: null, revlog: [], weights: { global: null, banks: {} } }
  });
  eq(rep.body.mode, 'replace', 'replace 模式回执');
  const after = await req('GET', '/api/backup');
  eq(after.body.data.banks.length, 1, 'replace 后仅剩 1 个题库');
  eq((await req('GET', '/api/banks/' + bankB.id)).status, 404, 'replace 后被移除的题库 404');
}

section('后端：资产（原始字节 + 内容寻址）');
{
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const up = await req('POST', '/api/assets', bytes, { 'Content-Type': 'image/png' });
  eq(up.status, 201, 'POST 原始字节 201');
  ok(/^as[0-9a-f]{8}-\d+$/.test(up.body.id), '返回内容寻址 id（' + up.body.id + '）');
  eq(up.body.bytes, 5, '回执含字节数');
  const got = await req('GET', '/api/assets/' + up.body.id);
  eq(got.status, 200, 'GET 取回字节 200');
  eq(new Uint8Array(got.body).length, 5, '字节长度一致');
  ok(String(got.type).indexOf('image/png') === 0, '回包 MIME 保留');
  const ids = await req('GET', '/api/assets');
  eq(ids.body.total, 1, '资产 id 列表');
  // 同字节重复上传 → 同 id（幂等去重）
  const again = await req('POST', '/api/assets', bytes, { 'Content-Type': 'image/png' });
  eq(again.body.id, up.body.id, '同内容重复上传幂等（同 id）');
  await req('DELETE', '/api/assets/' + up.body.id);
  eq((await req('GET', '/api/assets/' + up.body.id)).status, 404, '删除后取回 404');
  eq((await req('POST', '/api/assets', new Uint8Array(0), { 'Content-Type': 'image/png' })).status, 400, '空资产 400');
}

section('后端：删库级联');
{
  const A = (await req('POST', '/api/banks', { name: '级联库A' })).body;
  const B = (await req('POST', '/api/banks', { name: '级联库B' })).body;
  await req('POST', '/api/banks/' + A.id + '/questions', { type: 'judge', question: '级联题A', answer: '正确', content_hash: '2:e1' });
  await req('POST', '/api/banks/' + B.id + '/questions', { type: 'judge', question: '级联题B', answer: '正确', content_hash: '2:e2' });
  await req('POST', '/api/banks/' + A.id + '/wrong', { question_key: 'ka' });
  await req('PUT', '/api/banks/' + A.id + '/reviews', { items: { ka: { algo: 'fsrs' } } });
  await req('POST', '/api/revlog', { items: [{ t: 1, h: 'ka', r: 3, b: A.id }, { t: 2, h: 'kb', r: 3, b: B.id }, { t: 3, h: 'old', r: 3 }] });
  await req('PUT', '/api/fsrs-weights', { global: null, banks: { [A.id]: { w: [1] }, [B.id]: { w: [2] } } });
  await req('POST', '/api/history', { bankId: A.id, bankName: '级联库A', total: 1 });

  await req('DELETE', '/api/banks/' + A.id + '?cascade=true');
  eq((await req('GET', '/api/banks/' + A.id)).status, 404, '级联：题库删除');
  eq((await req('GET', '/api/banks/' + A.id + '/questions')).body.total, 0, '级联：题目清除');
  eq((await req('GET', '/api/banks/' + A.id + '/wrong')).body.items.length, 0, '级联：错题清除');
  eq(Object.keys((await req('GET', '/api/banks/' + A.id + '/reviews')).body.items).length, 0, '级联：复习计划清除');
  const log = (await req('GET', '/api/revlog')).body.items;
  ok(!log.some((e) => e.b === A.id), '级联：该库评分日志清除');
  ok(log.some((e) => e.b === B.id) && log.some((e) => !e.b), '级联：他库与旧无归属日志保留');
  const w = (await req('GET', '/api/fsrs-weights')).body;
  ok(!w.banks[A.id] && !!w.banks[B.id], '级联：该库 preset 清除、他库保留');
  eq((await req('GET', '/api/history?bank_id=' + A.id)).body.total, 0, '级联：该库历史清除');
  // 非级联
  await req('POST', '/api/banks/' + B.id + '/wrong', { question_key: 'kb' });
  await req('DELETE', '/api/banks/' + B.id + '?cascade=false');
  eq((await req('GET', '/api/banks/' + B.id)).status, 404, '非级联：题库条目删除');
  eq((await req('GET', '/api/banks/' + B.id + '/wrong')).body.items.length, 1, '非级联：用户数据保留');
}

section('后端：JSON 原子落盘与重启持久化');
{
  const dir = srv.dataDir;
  const b = (await req('POST', '/api/banks', { name: '持久化库' })).body;
  await req('POST', '/api/banks/' + b.id + '/questions', { type: 'judge', question: '持久化题', answer: '正确', content_hash: '2:persist' });
  ok(fs.existsSync(path.join(dir, 'banks.json')), '落盘 banks.json 存在');
  ok(fs.existsSync(path.join(dir, 'questions', b.id + '.json')), '题目按库单独落盘');
  ok(!fs.existsSync(path.join(dir, 'banks.json.tmp')), '原子写无残留 .tmp 文件');
  await srv.close();
  srv = await createServer({ port: 0, dataDir: dir }); // 同目录重启
  base = 'http://127.0.0.1:' + srv.port;
  const again = await req('GET', '/api/banks/' + b.id);
  eq(again.status, 200, '重启后题库仍在（持久化）');
  eq((await req('GET', '/api/banks/' + b.id + '/questions')).body.total, 1, '重启后题目仍在');
  const logTotal = (await req('GET', '/api/revlog')).body.total;
  ok(logTotal >= 1, '重启后评分日志仍在（' + logTotal + ' 条）');
}

section('后端：损坏的 JSON 数据文件不得静默当空库');
{
  const badDir = tmpDir();
  fs.writeFileSync(path.join(badDir, 'banks.json'), '{not-json', 'utf8');
  const badSrv = await createServer({ port: 0, dataDir: badDir });
  const badBase = 'http://127.0.0.1:' + badSrv.port;
  try {
    const r = await fetch(badBase + '/api/banks');
    eq(r.status, 500, '坏 banks.json → 500（不静默返回空库）');
  } finally {
    await badSrv.close();
    fs.rmSync(badDir, { recursive: true, force: true });
  }
}

section('适配器 parity：DATA_BACKEND=api 与 local 逐项一致（UI 零改动）');
{
  // 两个独立 harness 上下文（同一 Node 进程内互不干扰：各自 window/Storage）
  const apiCtx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = apiCtx;
  // fetch 计数包装：统计 reviews GET 次数，用于断言「按库缓存命中/写后失效」（不改变请求行为）
  let reviewGets = 0;
  const origFetch = globalThis.fetch;
  QB.ApiAdapter.useFetch((url, opts) => {
    const method = (opts && opts.method) || 'GET';
    if (method === 'GET' && String(url).indexOf('/reviews') >= 0) reviewGets++;
    return origFetch(url, opts);
  });
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  QB.DB.init();
  eq(QB.DB.backend, 'api', 'DATA_BACKEND=api 时门面选中 api 适配器');

  // 与 UI 相同的仓库调用面
  const bank = await QB.DB.banks.create({ name: 'parity 库', category: 'parity', sched: { newPerDay: 5, reviewPerDay: 10 } });
  ok(!!bank.id, 'api：banks.create 返回 id');
  eq(bank.sched.newPerDay, 5, 'api：创建时 sched.newPerDay 回读（new_per_day → newPerDay）');
  const savedSched = await QB.SchedSettings.save(bank, { newPerDay: 7, reviewPerDay: 12 });
  eq(savedSched.settings.newPerDay, 7, 'api：SchedSettings.save 返回归一设置');
  const rereadBank = await QB.DB.banks.get(bank.id);
  eq(rereadBank.sched.newPerDay, 7, 'api：sched 经 PATCH 落库并回读 newPerDay');
  eq(rereadBank.sched.reviewPerDay, 12, 'api：sched 回读 reviewPerDay');
  const batchRes = await QB.DB.questions.insertMany(bank.id, [
    { type: 'single', question: 'parity 题1', options: [{ letter: 'A', text: '对' }], answer: 'A' },
    { type: 'judge', question: 'parity 题2', answer: '正确' }
  ], { dedupe: false });
  eq(Object.keys(batchRes).sort().join(','), 'duplicates,inserted,skipped,total', 'api：insertMany 返回四键（与 local 同形）');
  eq(batchRes.inserted, 2, 'api：insertMany inserted=2');
  const dupRes = await QB.DB.questions.insertMany(bank.id, [
    { type: 'judge', question: 'parity 题2', answer: '正确' },
    { type: 'judge', question: '   ', answer: '正确' }
  ], { dedupe: true });
  eq(dupRes.inserted, 0, 'api：重复题干不新增');
  eq(dupRes.duplicates, 1, 'api：重复题干计 duplicates');
  eq(dupRes.skipped, 1, 'api：空题干计 skipped');
  eq(dupRes.total, 2, 'api：total 为该库总数（与 local 同语义）');
  eq(await QB.DB.questions.count(bank.id), 2, 'api：insertMany 后 count=2');
  const listed = await QB.DB.questions.list(bank.id, {});
  eq(listed.total, 2, 'api：questions.list total=2');
  const offList = await QB.DB.questions.list(bank.id, { offset: 1, limit: 2 });
  eq(offList.items.length, 1, 'api：offset=1/limit=2 返回第 2 题起（不再折算成整页）');
  eq(offList.items[0].id, listed.items[1].id, 'api：非整数倍 offset 读到正确题');
  const qa = listed.items[0];
  ok(!!qa.contentHash, 'api：题目回读带 contentHash（客户端算、服务端存）');
  // 客户端乐观并发：baseUpdatedAt 透传 base_updated_at；过期写抛 409
  const baseVer = qa.updatedAt;
  const upOk = await QB.DB.questions.update(qa.id, { difficulty: 4 }, { baseUpdatedAt: baseVer });
  eq(upOk.difficulty, 4, 'api：带匹配 baseUpdatedAt 更新成功');
  ok(upOk.updatedAt > baseVer, 'api：更新后 updatedAt 递增');
  let conflictErr = null;
  try { await QB.DB.questions.update(qa.id, { difficulty: 5 }, { baseUpdatedAt: baseVer }); }
  catch (e) { conflictErr = e; }
  eq(conflictErr && conflictErr.status, 409, 'api：过期 baseUpdatedAt 抛 409');
  eq(conflictErr && conflictErr.code, 'CONFLICT', 'api：错误码 CONFLICT');
  ok(conflictErr && String(conflictErr.message).indexOf('其他设备') >= 0, 'api：冲突消息可读');
  eq((await QB.DB.questions.get(qa.id)).difficulty, 4, 'api：冲突后服务端值未被覆盖');
  ok(typeof QB.DB.questions.revision() === 'number', 'api：revision() 为客户端写修订号（数值；返回非数值会被 db.js 折算到缓存初值 -1 而永久命中旧数据）');
  const load1 = await QB.DB.loadQuestions(bank.id);
  const load2 = await QB.DB.loadQuestions(bank.id);
  eq(load1.total, 2, 'api：loadQuestions 返回 2 题');
  ok(load2.total === 2, 'api：二次 loadQuestions 一致（缓存命中复用同数组）');
  const revBefore = QB.DB.questions.revision();
  await QB.DB.questions.insertMany(bank.id, [{ type: 'judge', question: 'parity 题3', answer: '正确' }], { dedupe: false });
  ok(QB.DB.questions.revision() > revBefore, 'api：写操作令修订号 +1（缓存失效依据）');
  eq((await QB.DB.loadQuestions(bank.id)).total, 3, 'api：写后 loadQuestions 读到新数据（缓存正确失效，无旧数据残留）');

  await QB.DB.progress.wrongAdd(bank.id, qa);
  eq((await QB.DB.progress.wrongList(bank.id))[0].wrongCount, 1, 'api：wrongAdd 经 wire 映射回读 wrongCount');
  await QB.DB.progress.favoriteToggle(bank.id, qa);
  eq((await QB.DB.progress.favoriteList(bank.id))[0].questionKey, QB.makeQuestionKey(qa), 'api：favorites 回读 questionKey');
  const added = await QB.DB.progress.historyAdd({ bankId: bank.id, bankName: 'parity 库', total: 1, correct: 1, byType: { single: { correct: 1, total: 1 } }, durationMs: 500 });
  ok(added && typeof added.id === 'string' && added.createdAt > 0, 'api：historyAdd 返回新增记录（id/createdAt），与 local 同形');
  const hist = await QB.DB.progress.historyList(bank.id);
  eq(hist[0].byType.single.correct, 1, 'api：history 回读 byType');
  eq(hist[0].durationMs, 500, 'api：history 回读 durationMs');
  const histUpd = await QB.DB.progress.historyUpdate(added.id, { score: 42, correct: 0 });
  eq(histUpd.score, 42, 'api：historyUpdate 回写得分');
  eq(histUpd.id, added.id, 'api：historyUpdate 保留 id');

  // 筛选查询不得污染 count 缓存（否则考勤/状态栏显示筛选后总数）
  {
    await QB.DB.questions.count(bank.id); // 预热真值 3
    const filtered = await QB.DB.questions.list(bank.id, { type: 'judge' });
    eq(filtered.total, 2, 'api：筛选题型 total=2');
    eq(await QB.DB.questions.count(bank.id), 3, 'api：筛选后 count 仍为题库总数 3（缓存未被筛选 total 覆盖）');
  }

  // content_hash：内容变更由「合并后的完整题目」重算；组织属性变更不发 hash
  {
    const beforeQ = await QB.DB.questions.get(qa.id);
    const changed = await QB.DB.questions.update(qa.id, { question: 'parity 题1（改）' });
    eq(changed.contentHash, QB.makeContentHash(Object.assign({}, beforeQ, { question: 'parity 题1（改）' })), 'api：改题干后 contentHash 按合并结果重算');
    const analysisOnly = await QB.DB.questions.update(qa.id, { analysis: '只改解析' });
    eq(analysisOnly.contentHash, changed.contentHash, 'api：只改解析不改 contentHash');
  }

  eq(Object.keys(await QB.DB.reviews.list(bank.id)).length, 0, 'api：reviews 初始空');
  await QB.DB.reviews.save(bank.id, { h1: { algo: 'fsrs', stability: 4.5 } });
  eq((await QB.DB.reviews.list(bank.id)).h1.stability, 4.5, 'api：reviews save/list 往返');

  // reviews 按库缓存（计划设计项「渲染热路径」）：同库两次 list 之间只打一次 GET；写路径一律失效
  {
    const before = reviewGets;
    await QB.DB.reviews.save(bank.id, { h1: { algo: 'fsrs', stability: 4.5 } }); // 写 → 失效
    await QB.DB.reviews.list(bank.id);
    await QB.DB.reviews.list(bank.id);
    eq(reviewGets - before, 1, 'api：reviews 缓存命中——写后连续两次 list 只打一次 GET');
    await QB.DB.reviews.save(bank.id, { h1: { algo: 'fsrs', stability: 4.5 } }); // 再写 → 再失效
    await QB.DB.reviews.list(bank.id);
    eq(reviewGets - before, 2, 'api：reviews.save 再次令缓存失效——下次 list 重新 GET');
  }

  // backup.import 后两份缓存整表清空（reviews 由 GET 计数证明；count 由「旧值 vs 真值」证明）
  {
    const before2 = reviewGets;
    await QB.DB.backup.import({ data: (await QB.DB.backup.export()).data }, 'merge');
    await QB.DB.reviews.list(bank.id);
    eq(reviewGets - before2, 1, 'api：backup.import 后 reviews 缓存被清空（下次 list 重新 GET）');

    await QB.DB.questions.count(bank.id); // 预热 count 缓存（上一步 import 已清空）
    await req('POST', '/api/banks/' + bank.id + '/questions', { type: 'judge', question: '缓存清空探针题', answer: '正确' });
    const cachedCount = await QB.DB.questions.count(bank.id);
    const truth = (await req('GET', '/api/banks/' + bank.id + '/questions')).body.total;
    ok(cachedCount < truth, 'api：count 缓存命中时读到旧值（证明缓存生效：' + cachedCount + ' < ' + truth + '）');
    await QB.DB.backup.import({ data: (await QB.DB.backup.export()).data }, 'merge');
    eq(await QB.DB.questions.count(bank.id), truth, 'api：backup.import 后 count 缓存清空（重新 GET 到真值）');
  }
  await QB.DB.revlog.append([{ t: 5, h: 'h1', r: 3, b: bank.id }]);
  const log = await QB.DB.revlog.list();
  ok(log.some((e) => e.h === 'h1' && e.b === bank.id), 'api：revlog append/list 往返');
  await QB.DB.weights.write({ global: { w: QB.FSRS.DEFAULT_W, trainedAt: 7 }, banks: {} });
  eq((await QB.DB.weights.read()).global.trainedAt, 7, 'api：weights write/read 往返');

  // 题库元数据乐观并发：适配器 baseUpdatedAt → 409 诚实抛出，不覆盖他端修改
  const cb = await QB.DB.banks.create({ name: '并发库' });
  const cbV1 = cb.updatedAt;
  const cbOk = await QB.DB.banks.update(cb.id, { name: '并发库2' }, { baseUpdatedAt: cbV1 });
  eq(cbOk.name, '并发库2', 'api：匹配版本题库更新成功');
  ok(cbOk.updatedAt > cbV1, 'api：题库 updatedAt 递增');
  let cbErr = null;
  try { await QB.DB.banks.update(cb.id, { name: '并发库3' }, { baseUpdatedAt: cbV1 }); } catch (e) { cbErr = e; }
  eq(cbErr && cbErr.status, 409, 'api：过期版本抛 409');
  eq(cbErr && cbErr.code, 'CONFLICT', 'api：题库冲突错误码 CONFLICT');
  ok(cbErr && String(cbErr.message).indexOf('其他设备') >= 0, 'api：题库冲突消息可读');
  eq((await QB.DB.banks.get(cb.id)).name, '并发库2', 'api：冲突未覆盖他端修改');
  await QB.DB.banks.remove(cb.id);

  const bytes = new Uint8Array([9, 8, 7]);
  QB.Assets.useDriver(QB.ApiAdapter.assetDriver());
  const id = QB.Assets.idFor(bytes);
  await QB.Assets.put(bytes, 'image/png');
  const rec = await QB.Assets.get(id);
  ok(rec && rec.bytes.length === 3, 'api：资产 put/get 往返（id 与服务端 FNV 一致）');
  eq((await QB.Assets.ids()).indexOf(id) >= 0, true, 'api：资产 ids 含该 id');

  const payload = await QB.DB.backup.export();
  ok(payload.data && payload.data.banks, 'api：backup.export 返回后端口径载荷');
  const bankCount = payload.data.banks.length;
  await QB.DB.backup.import({ data: payload.data }, 'merge');
  eq((await QB.DB.banks.list()).length, bankCount, 'api：backup.import merge 后库数不变');

  // 级联删除（与 local 同语义）
  const tmp = await QB.DB.banks.create({ name: 'parity 级联' });
  await QB.DB.questions.insertMany(tmp.id, [{ type: 'judge', question: 'q', answer: '正确' }], { dedupe: false });
  const tq = (await QB.DB.questions.list(tmp.id, {})).items[0];
  await QB.DB.progress.wrongAdd(tmp.id, tq);
  await QB.DB.reviews.save(tmp.id, { x: { algo: 'fsrs' } });
  await QB.DB.revlog.append([{ t: 9, h: 'x', r: 3, b: tmp.id }]);
  await QB.DB.weights.write({ global: null, banks: { [tmp.id]: { w: QB.FSRS.DEFAULT_W } } });
  // API 后端删库由服务端级联完成，不得回落到本地 revlog 清理（本地 keys() 0 次）
  const prevStrict = QB.Storage.__strictReads;
  QB.Storage.__strictReads = true;
  const origKeys = QB.Storage.keys;
  let localKeysCalls = 0;
  QB.Storage.keys = function () { localKeysCalls++; return origKeys.apply(QB.Storage, arguments); };
  let removeErr = null;
  try { await QB.DB.banks.remove(tmp.id); } catch (e) { removeErr = e; }
  QB.Storage.keys = origKeys;
  QB.Storage.__strictReads = prevStrict;
  ok(!removeErr, 'api：严格模式下删库不抛错（实测 ' +
    (removeErr ? (removeErr.code || removeErr.message) : 'ok') + '）');
  eq(localKeysCalls, 0, 'api：删库不触碰本地 keys()（实测 ' + localKeysCalls + ' 次）');
  ok(!(await QB.DB.banks.get(tmp.id)), 'api：级联删库（题库条目）');
  eq(await QB.DB.questions.count(tmp.id), 0, 'api：级联删库（题目）');
  eq((await QB.DB.progress.wrongList(tmp.id)).length, 0, 'api：级联删库（错题）');
  eq(Object.keys(await QB.DB.reviews.list(tmp.id)).length, 0, 'api：级联删库（复习计划）');
  ok(!(await QB.DB.revlog.list()).some((e) => e.b === tmp.id), 'api：级联删库（评分日志）');
  eq(Object.keys((await QB.DB.weights.read()).banks).length, 0, 'api：级联删库（权重 preset）');
}

section('作答热路径请求收敛（api）：reviews.record + 权重缓存');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  const origFetch = globalThis.fetch;
  let calls = [];
  QB.ApiAdapter.useFetch((url, opts) => {
    calls.push({ method: (opts && opts.method) || 'GET', url: String(url).replace(base, ''), body: opts && opts.body });
    return origFetch(url, opts);
  });
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '热路径库' });
  const q = { type: 'single', question: '热路径题', options: [{ letter: 'A', text: '对' }, { letter: 'B', text: '错' }], answer: 'A' };
  q.contentHash = QB.makeContentHash(q);

  calls = [];
  await QB.SRSStore.grade(bank.id, q, 2, 1000);
  eq(calls.length, 4, '首次作答 4 请求（GET reviews + GET weights + GET bank sched + PATCH record）');
  eq(calls.filter((c) => c.method === 'GET' && c.url.indexOf('/fsrs-weights') >= 0).length, 1, '首次作答读一次权重');
  eq(calls.filter((c) => c.method === 'GET' && /^\/api\/banks\/[^/]+$/.test(c.url)).length, 1,
    '首次作答读一次题库调度设置（SchedSettings 唯一解析点；后续按库缓存命中）');
  const writeCall = calls[calls.length - 1];
  eq(writeCall.method, 'PATCH', '状态与日志经 PATCH reviews 增量提交');
  const sent = JSON.parse(writeCall.body);
  eq(Object.keys(sent.items).length, 1, 'B1：增量上行只含本批改动的 1 个 content_hash');
  eq(sent.items[q.contentHash].algo, 'fsrs', 'B1：增量载荷含完整调度状态');
  const savedMap = (await req('GET', '/api/banks/' + bank.id + '/reviews')).body.items;
  ok(savedMap[q.contentHash] && savedMap[q.contentHash].algo === 'fsrs', '服务端已落调度状态');
  const log1 = (await req('GET', '/api/revlog')).body.items.filter((e) => e.b === bank.id);
  eq(log1.length, 1, '同一 PATCH 请求写入 1 条评分日志');

  calls = [];
  await QB.SRSStore.grade(bank.id, q, 2, 2000);
  eq(calls.length, 1, '热态作答仅 1 请求（reviews/weights 缓存命中，GET 归零）');
  eq(calls[0].method, 'PATCH', '热态请求为 PATCH reviews（增量）');
  const log2 = (await req('GET', '/api/revlog')).body.items.filter((e) => e.b === bank.id);
  eq(log2.length, 2, '第二次作答再写 1 条日志');

  calls = [];
  await QB.SRSStore.gradeMany(bank.id, [{ question: q, rating: 2 }, { question: q, rating: 3 }], 3000);
  eq(calls.length, 1, '交卷批量 gradeMany 仍仅 1 请求（日志随记录一起提交）');
  const log3 = (await req('GET', '/api/revlog')).body.items.filter((e) => e.b === bank.id);
  eq(log3.length, 4, '批量提交写入 2 条日志');

  calls = [];
  await QB.DB.progress.wrongAdd(bank.id, q);
  eq(calls.length, 1, '错题额外 1 请求（错误题热路径合计 2）');

  // 权重缓存：write 后命中、remove 后重新 GET
  await QB.DB.weights.write({ global: { w: QB.FSRS.DEFAULT_W, trainedAt: 11 }, banks: {} });
  calls = [];
  await QB.DB.weights.read();
  eq(calls.length, 0, 'weights.write 后缓存命中，无 GET');
  await QB.DB.weights.remove();
  calls = [];
  await QB.DB.weights.read();
  eq(calls.length, 1, 'weights.remove 后缓存丢弃，重新 GET');

  // 服务端拒绝非数组 revlog（不静默半写）
  const bad = await req('PUT', '/api/banks/' + bank.id + '/reviews', { items: {}, revlog: 'x' });
  eq(bad.status, 400, 'revlog 非数组 → 400');
  eq(bad.body.error.code, 'BAD_REQUEST', 'revlog 非数组错误码 BAD_REQUEST');
}

section('B1 增量复习写入（PATCH）与 B3 revlog 版本');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts));
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '增量复习库' });

  await QB.DB.reviews.save(bank.id, {
    keep1: { algo: 'fsrs', last: 10, stability: 1 },
    keep2: { algo: 'fsrs', last: 20, stability: 2 }
  });
  await QB.DB.reviews.list(bank.id); // 缓存 rev=1
  const rev0 = QB.DB.revlog.revision();
  const res = await QB.DB.reviews.patch(bank.id, {
    add1: { algo: 'fsrs', last: 100, stability: 3 }
  }, [{ t: 100, h: 'add1', r: 3, b: bank.id }]);
  const server = (await req('GET', '/api/banks/' + bank.id + '/reviews')).body;
  ok(server.items.keep1 && server.items.keep2 && server.items.add1, 'B1：PATCH 只合并增量，未提交键保留');
  eq(server.rev, 2, 'B1：PATCH 递增服务端 rev');
  eq(res.logged, 1, 'B1：增量写同时追加 1 条评分日志');
  ok(QB.DB.revlog.revision() > rev0, 'B3：revlog.revision() 随评分写入自增');
  eq((await QB.DB.reviews.list(bank.id)).add1.stability, 3, 'B1：增量写后本地缓存同步');

  await QB.DB.reviews.patch(bank.id, { keep1: null }, []);
  const afterDel = (await req('GET', '/api/banks/' + bank.id + '/reviews')).body;
  ok(!afterDel.items.keep1 && afterDel.items.keep2, 'B1：PATCH null 删除指定键且不影响其它键');
  ok(!(await QB.DB.reviews.list(bank.id)).keep1, 'B1：null 删除同步本地缓存');

  const miss = await req('PATCH', '/api/banks/' + bank.id + '/reviews', { revlog: [] });
  eq(miss.status, 400, 'PATCH 缺 items → 400');
  const conf = await req('PATCH', '/api/banks/' + bank.id + '/reviews', {
    items: { add2: { algo: 'fsrs', last: 5 } }, base_rev: 0
  });
  eq(conf.status, 409, 'PATCH base_rev 过期 → 409');
  ok(conf.body.current && conf.body.rev === afterDel.rev, '409 返回 current 与最新 rev');
  await QB.DB.banks.remove(bank.id);
}

section('多端复习进度冲突：409 + 按 last 合并重试');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts));
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '复习合并库' });

  await QB.DB.reviews.list(bank.id); // 本端缓存 rev=0
  // 模拟另一端先写一条：服务端 rev 变为 1
  await req('PUT', '/api/banks/' + bank.id + '/reviews', {
    items: { b1: { algo: 'fsrs', last: 200, stability: 2 } }
  });

  const rec = await QB.DB.reviews.record(bank.id, {
    a1: { algo: 'fsrs', last: 100, stability: 1 }
  }, [{ t: 100, h: 'a1', r: 2, b: bank.id }]);
  eq(rec.merged, true, '过期 rev 触发 409 后合并重试');
  const list = await QB.DB.reviews.list(bank.id);
  ok(list.a1 && list.b1, '合并后本端缓存含双方键');
  const server = (await req('GET', '/api/banks/' + bank.id + '/reviews')).body;
  ok(server.items.a1 && server.items.b1, '服务端落盘含双方键');
  eq(server.rev, 2, '合并重试后 rev=2');
  const logs = (await req('GET', '/api/revlog')).body.items.filter((e) => e.b === bank.id);
  eq(logs.length, 1, '冲突重试只追加一次评分日志');
  await QB.DB.banks.remove(bank.id);
}

section('409 可重放冲突解决：连续冲突按最新 current 重新合并');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  const calls = [];
  const scripted = []; // 依次消费的脚本化 409/200 响应；空则透传真实服务端
  let forever = null; // { current, rev }：每次都 409，用于验证重放上限
  const realFetch = fetch;
  QB.ApiAdapter.useFetch((url, opts) => {
    const method = (opts && opts.method) || 'GET';
    if (method === 'PATCH' && String(url).indexOf('/reviews') >= 0) {
      calls.push(opts.body ? JSON.parse(opts.body) : null);
      const hit = scripted.shift();
      if (hit) {
        return Promise.resolve(new Response(JSON.stringify(hit.body), {
          status: hit.status, headers: { 'content-type': 'application/json' }
        }));
      }
      if (forever) {
        forever.rev += 1;
        return Promise.resolve(new Response(JSON.stringify({
          error: { code: 'CONFLICT', message: 'rev 过期' }, current: forever.current, rev: forever.rev
        }), { status: 409, headers: { 'content-type': 'application/json' } }));
      }
    }
    return realFetch(url, opts);
  });
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '重放冲突库' });
  await QB.DB.reviews.list(bank.id); // 本端 rev=0

  // 1) 连续两次 409，第三轮成功：每轮都必须用**最新** rev 作为 base_rev
  scripted.push(
    { status: 409, body: { error: { code: 'CONFLICT', message: 'rev 过期' }, current: { z1: { algo: 'fsrs', last: 300 } }, rev: 1 } },
    { status: 409, body: { error: { code: 'CONFLICT', message: 'rev 过期' }, current: { z1: { algo: 'fsrs', last: 300 }, z2: { algo: 'fsrs', last: 400 } }, rev: 2 } },
    { status: 200, body: { saved: 1, logged: 0, rev: 3 } }
  );
  const rec = await QB.DB.reviews.patch(bank.id, { a1: { algo: 'fsrs', last: 100 } }, []);
  eq(rec.merged, true, '连续 409 后仍合并成功');
  eq(rec.replays, 2, '重放 2 轮后成功');
  eq(calls.length, 3, '共发出 3 次 PATCH');
  eq(calls[1].base_rev, 1, '第一轮重放用 409 返回的 rev=1');
  eq(calls[2].base_rev, 2, '第二轮重放用最新 rev=2（不复用旧 rev）');
  ok(calls[2].items.a1 && calls[2].items.z1 === undefined, '重放载荷只含我方键，服务端键不回流');

  // 2) 对方更新更快：重放时丢弃过期键，载荷收敛为空，不覆盖对方
  scripted.push(
    { status: 409, body: { error: { code: 'CONFLICT', message: 'rev 过期' }, current: { a2: { algo: 'fsrs', last: 900 } }, rev: 7 } },
    { status: 200, body: { saved: 0, logged: 0, rev: 8 } }
  );
  const baseIdx = calls.length;
  const rec2 = await QB.DB.reviews.patch(bank.id, { a2: { algo: 'fsrs', last: 200 } }, []);
  eq(calls[baseIdx].items.a2.last, 200, '首轮带上我方 a2');
  eq(Object.keys(calls[baseIdx + 1].items).length, 0, '重放时对方 last 更大 → 收敛为空载荷');
  eq(rec2.replays, 1, '收敛重放 1 轮');

  // 3) 持续冲突超过重放上限：抛错（带 replays）并清缓存，下次读必须回源
  forever = { current: { zz: { algo: 'fsrs', last: 1 } }, rev: 20 };
  const base3 = calls.length;
  let thrown = null;
  try {
    await QB.DB.reviews.patch(bank.id, { a3: { algo: 'fsrs', last: 500 } }, []);
  } catch (e) { thrown = e; }
  eq(thrown && thrown.status, 409, '超上限时抛出最后一次 409');
  eq(thrown && thrown.replays, 3, '重放次数 = 上限 3');
  eq(calls.length - base3, 4, '首次 + 3 轮重放共 4 次 PATCH');
  forever = null;
  const reread = await QB.DB.reviews.list(bank.id);
  eq(Object.keys(reread).length, 0, '失败后缓存已清（重新回源，返回服务端空表）');
  await QB.DB.banks.remove(bank.id);
}

section('后端数据边界回归（A1 updated_at / A2 reviews 污染 / A3 权威 hash）');
{
  // A1/A3 的脏数据场景需要直接改盘上的 JSON（API 不允许写非法版本号）
  const dir = tmpDir();
  const mk = () => createStore(dir);
  let store = mk();
  const bank = store.banks.create({ name: '边界库' });
  const forged = store.questions.create(bank.id, {
    type: 'single', question: '权威 hash 题', options: [{ letter: 'A', text: '对' }], answer: 'A',
    content_hash: '2:forged'
  });
  ok(forged.content_hash !== '2:forged', 'A3 服务端忽略客户端伪造 content_hash');
  // 与客户端同一实现：服务端重算必须逐字节等于 QB.makeContentHash
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  eq(forged.content_hash, ctx.QB.makeContentHash(forged), 'A3 服务端重算与客户端 makeContentHash 一致');

  // A1：旧题缺 updated_at → 下一次写补写为有限值，且留下可回溯审计
  let list = JSON.parse(fs.readFileSync(path.join(dir, 'questions', bank.id + '.json'), 'utf8'));
  delete list[0].updated_at;
  fs.writeFileSync(path.join(dir, 'questions', bank.id + '.json'), JSON.stringify(list));
  store = mk(); // 新实例，绕过旧内存缓存
  const repaired = store.questions.update(forged.id, { difficulty: 5 }, {});
  ok(repaired && Number.isFinite(repaired.question.updated_at) && repaired.question.updated_at > 0,
    'A1 缺 updated_at 的旧题被补写为有限时间戳');
  const repairs = JSON.parse(fs.readFileSync(path.join(dir, 'repairs.json'), 'utf8'));
  ok(Array.isArray(repairs) && repairs.some((r) => r.kind === 'updated_at_missing' && r.question_id === forged.id),
    'A1 补写写入 repairs.json（可回溯）');
  const badBase = store.questions.update(forged.id, { difficulty: 6 }, { baseUpdatedAt: 'abc' });
  ok(badBase && badBase.invalid === true, 'A1 非法 base_updated_at → invalid（路由映射 400）');

  // A3 存量兼容：老行是旧版裸 hash，再导入同内容题必须去重（双读重算）
  list = JSON.parse(fs.readFileSync(path.join(dir, 'questions', bank.id + '.json'), 'utf8'));
  list[0].content_hash = 'deadbeef';
  fs.writeFileSync(path.join(dir, 'questions', bank.id + '.json'), JSON.stringify(list));
  store = mk();
  const again = store.questions.insertMany(bank.id, [{
    type: 'single', question: '权威 hash 题', options: [{ letter: 'A', text: '对' }], answer: 'A',
    content_hash: '2:another'
  }], { mode: 'merge' });
  eq(again.duplicates, 1, 'A3 旧版 hash 存量行按现算法重算后仍能去重');

  // A2：缺 items 的 PUT /reviews 必须 4xx，且不得把 base_rev/revlog 写成伪状态键
  const polluteBank = (await req('POST', '/api/banks', { name: '污染库' })).body;
  const missingItems = await req('PUT', '/api/banks/' + polluteBank.id + '/reviews', {
    base_rev: 999, revlog: [{ t: 1, h: 'x', r: 2 }]
  });
  eq(missingItems.status, 400, 'A2 缺 items → 400');
  const arrayItems = await req('PUT', '/api/banks/' + polluteBank.id + '/reviews', { items: [] });
  eq(arrayItems.status, 400, 'A2 items 为数组 → 400');
  const clean = (await req('GET', '/api/banks/' + polluteBank.id + '/reviews')).body;
  eq(Object.keys(clean.items).length, 0, 'A2 调度表未被 base_rev/revlog 污染');
  eq(clean.rev, 0, 'A2 拒绝请求未递增 rev');

  // A3 HTTP 路径：PATCH 改内容后服务端按合并结果重算
  const q3 = (await req('POST', '/api/banks/' + polluteBank.id + '/questions', {
    type: 'judge', question: '权威题', answer: '正确', content_hash: '2:fake'
  })).body;
  eq(q3.content_hash, ctx.QB.makeContentHash(q3), 'A3 HTTP create 的 hash 与客户端一致');
  const patched = (await req('PATCH', '/api/questions/' + q3.id, { question: '权威题（改）' })).body;
  eq(patched.content_hash, ctx.QB.makeContentHash(patched), 'A3 HTTP patch 后 hash 按合并结果重算');
  ok(patched.content_hash !== q3.content_hash, 'A3 内容变更后 hash 随之变化');
}

section('跨布局整链 E2E：本地备份 → 真实后端（POST /api/backup）→ 读回 → 再恢复到本地');
{
  // 1) local 模式造数据 → 本地布局备份载荷（questions:<id>:meta 分片 + user:*/meta:*）
  const ctxL = await createHarness(path.resolve(__dirname, '..'));
  const L = ctxL.QB;
  L.DB.init();
  const bank = await L.DB.banks.create({ name: '整链库', category: 'chain' });
  await L.DB.questions.insertMany(bank.id, [
    { type: 'single', question: '整链题1', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
    { type: 'judge', question: '整链题2', answer: '正确' }
  ], { dedupe: false });
  const localQs = (await L.DB.questions.list(bank.id, {})).items;
  await L.DB.progress.wrongAdd(bank.id, localQs[0]);
  await L.DB.progress.historyAdd({ bankId: bank.id, bankName: '整链库', mode: 'practice', total: 2, correct: 1, byType: { single: { correct: 1, total: 2 } }, durationMs: 34127 });
  await L.DB.revlog.append([{ h: localQs[0].contentHash, r: 3, b: bank.id }]);
  await L.DB.weights.write({ global: { w: L.FSRS.DEFAULT_W, trainedAt: 8 }, banks: {} });
  const localBackup = await L.Backup.buildBackup();
  ok(!L.Backup.isServerFormat(localBackup.data), '整链：本地模式导出的是本地布局载荷');
  const lm = localBackup.data[L.KEYS.questionsMeta(bank.id)];
  ok(!!lm && lm.v === 3 && lm.count === 2, '整链：本地载荷含分片清单 v3/count=2（确为本地布局）');

  // 2) api 模式（指向真实参考后端）恢复该本地备份 → localToServer + POST /api/backup?mode=replace
  const ctxA = await createHarness(path.resolve(__dirname, '..'));
  const A = ctxA.QB;
  A.CONFIG.DATA_BACKEND = 'api';
  A.CONFIG.API_BASE_URL = base;
  A.ApiAdapter.useFetch((url, opts) => fetch(url, opts)); // harness 的 window 无 fetch，需注入（同 parity 段）
  A.DB.init();
  eq(A.DB.backend, 'api', '整链：恢复端为 api 模式');
  const r = await A.Backup.applyBackup(localBackup, { mode: 'replace' });
  eq(r.mode, 'replace', '整链：恢复回执 replace');
  eq((await A.DB.banks.list()).length, 1, '整链：服务端仅剩该库（replace）');
  eq(await A.DB.questions.count(bank.id), 2, '整链：服务端题目数 2');
  eq((await A.DB.progress.wrongList(bank.id))[0].wrongCount, 1, '整链：服务端错题回读 wrongCount');

  // 3) 直接读 HTTP 载荷：核对「到达服务端的确实是后端布局（snake_case + 按库归集）」
  const wire = (await req('GET', '/api/backup')).body.data;
  eq(wire.banks.length, 1, '整链：后端口径 banks 1 个');
  eq(wire.banks[0].id, bank.id, '整链：题库 id 原样保留');
  eq(wire.banks[0].created_at, bank.createdAt, '整链：createdAt → created_at');
  eq(wire.questions[bank.id].length, 2, '整链：题目归集到 questions:{bankId}');
  eq(wire.questions[bank.id][0].bank_id, bank.id, '整链：题目带 bank_id');
  eq(wire.questions[bank.id][1].content_hash, localQs[1].contentHash, '整链：contentHash → content_hash 一致');
  eq(wire.questions[bank.id][1].question, '整链题2', '整链：题面一致');
  eq(wire.progress[bank.id].wrong[0].wrong_count, 1, '整链：questionKey→question_key、wrongCount→wrong_count');
  eq(wire.history[0].duration_ms, 34127, '整链：durationMs → duration_ms');
  ok(!!wire.history[0].created_at, '整链：createdAt → created_at（历史）');
  eq(wire.revlog.length, 1, '整链：user:revlog → revlog');
  eq(wire.revlog[0].b, bank.id, '整链：revlog 题库归属保留');
  eq(wire.weights.global.w.length, L.FSRS.DEFAULT_W.length, '整链：meta:fsrsWeights → weights');

  // 4) 把真实后端载荷再恢复到另一个 local 模式上下文 → 与步骤 1 的数据等价（整链闭环）
  const ctxL2 = await createHarness(path.resolve(__dirname, '..'));
  const L2 = ctxL2.QB;
  L2.DB.init();
  ok(L2.Backup.isServerFormat(wire), '整链：服务端载荷被识别为后端布局');
  await L2.Backup.applyBackup({ app: 'qforge-backup', version: L2.CONFIG.VERSION, exportedAt: new Date().toISOString(), data: wire }, { mode: 'replace' });
  const back = await L2.DB.banks.list();
  eq(back.length, 1, '整链闭环：本地仅 1 库');
  eq(back[0].id, bank.id, '整链闭环：库 id 与源一致');
  eq(back[0].name, '整链库', '整链闭环：库名一致');
  eq(back[0].createdAt, bank.createdAt, '整链闭环：created_at → createdAt 往返一致');
  const backQs = (await L2.DB.questions.list(bank.id, {})).items;
  eq(backQs.length, 2, '整链闭环：题目 2 道（由分片重建）');
  eq(backQs[0].question, '整链题1', '整链闭环：题面一致');
  eq(backQs[1].contentHash, localQs[1].contentHash, '整链闭环：content_hash → contentHash 一致');
  const backWrong = await L2.DB.progress.wrongList(bank.id);
  eq(backWrong[0].questionKey, L2.makeQuestionKey(localQs[0]), '整链闭环：错题键一致');
  eq(backWrong[0].wrongCount, 1, '整链闭环：wrong_count → wrongCount 一致');
  eq((await L2.DB.progress.historyList(bank.id))[0].durationMs, 34127, '整链闭环：历史用时一致');
  ok((await L2.DB.revlog.list()).some((e) => e.b === bank.id), '整链闭环：revlog 归属一致');
  eq((await L2.DB.weights.read()).global.trainedAt, 8, '整链闭环：权重 meta（trainedAt）保留');
}

section('R-09 列表 ETag：304 协商缓存与写后刷新');
{
  // 1) 服务端层：ETag 存在、命中回 304（空体）、内容变化后旧 ETag 失效
  const created = (await req('POST', '/api/banks', { name: 'ETag 库' })).body;
  const first = await req('GET', '/api/banks');
  ok(!!first.headers.get('etag'), 'GET /api/banks 返回 ETag');
  eq(first.headers.get('cache-control'), 'no-store', 'ETag 响应仍 no-store（条件请求由客户端显式发起）');
  const second = await req('GET', '/api/banks', undefined, { 'If-None-Match': first.headers.get('etag') });
  eq(second.status, 304, 'If-None-Match 命中 → 304');
  eq(second.type, '', '304 无 JSON 响应体');
  await req('PATCH', '/api/banks/' + created.id, { name: 'ETag 库改名' });
  const third = await req('GET', '/api/banks', undefined, { 'If-None-Match': first.headers.get('etag') });
  eq(third.status, 200, '内容变化后同一 If-None-Match → 200（不接受旧 ETag）');

  // 2) 适配器层：304 复用上次解析结果；写后 200 刷新
  const ctx = await createHarness(ROOT);
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = base;
  const seen = [];
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts).then((r) => {
    if ((opts && opts.method) === 'GET') seen.push(String(url).replace(base, '') + ' -> ' + r.status);
    return r;
  }));
  QB.DB.init();
  const bank = await QB.DB.banks.create({ name: '适配器 ETag 库' });
  await QB.DB.questions.create(bank.id, {
    type: 'single', question: 'ETag 题', options: [{ letter: 'A', text: '对' }], answer: 'A'
  });
  const l1 = await QB.DB.banks.list();
  const l2 = await QB.DB.banks.list();
  eq(l2.length, l1.length, '第二次 /api/banks 内容一致（304 复用缓存）');
  ok(seen.some((s) => s === '/api/banks -> 304'), '适配器第二次 /api/banks 命中 304');
  await QB.DB.banks.update(bank.id, { name: '适配器改名' });
  const l3 = await QB.DB.banks.list();
  eq(l3.find((x) => x.id === bank.id).name, '适配器改名', '写后列表 200 刷新（不返回旧缓存）');
  const q1 = await QB.DB.questions.list(bank.id);
  const q2 = await QB.DB.questions.list(bank.id);
  eq(q2.total, q1.total, '题目列表 304 复用内容一致');
  ok(seen.some((s) => s.indexOf('/questions -> 304') >= 0), '题目列表第二次命中 304');
}

await srv.close();

section('后端不可达时的诚实拒绝（无假数据）');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = 'http://127.0.0.1:1'; // 无人监听
  // 注入 fetch：否则 req 会在「没注入 fetch」这一步就抛错，断言便测不到真正的网络失败路径
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts));
  QB.DB.init();
  let err = null;
  try { await QB.DB.banks.list(); } catch (e) { err = e; }
  ok(!!err, 'api 后端不可达时抛错（不静默返回假数据）');
  const msg = String(err && err.message);
  ok(/ECONNREFUSED|fetch failed|Failed to fetch|network/i.test(msg) && msg.indexOf('没有 fetch') < 0,
    '错误信息指向网络失败（' + msg + '）');
}

section('api 适配器：Bearer 令牌自动附带与 401 诚实抛出');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  const authSrv = await createServer({ port: 0, dataDir: tmpDir(), token: 'adapter-token' });
  const authBase = 'http://127.0.0.1:' + authSrv.port;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = authBase;
  QB.CONFIG.NETWORK.API_TOKEN = 'adapter-token';
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts));
  QB.DB.init();
  eq((await QB.DB.banks.list()).length, 0, '正确令牌：适配器请求成功');
  QB.CONFIG.NETWORK.API_TOKEN = 'wrong-token';
  let err = null;
  try { await QB.DB.banks.list(); } catch (e) { err = e; }
  eq(err && err.status, 401, '错误令牌：适配器抛 401');
  eq(err && err.code, 'UNAUTHORIZED', '错误令牌：错误码 UNAUTHORIZED');
  ok(err && String(err.message).indexOf('API 令牌') >= 0, '错误令牌：消息可读');
  await authSrv.close();
}

section('api 适配器：429 限流诚实抛出');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  const rlSrv = await createServer({ port: 0, dataDir: tmpDir(), rateLimit: { max: 1, windowMs: 60000 } });
  const rlBase = 'http://127.0.0.1:' + rlSrv.port;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = rlBase;
  QB.ApiAdapter.useFetch((url, opts) => fetch(url, opts));
  QB.DB.init();
  eq((await QB.DB.banks.list()).length, 0, '限流窗口内首次请求成功');
  let err = null;
  try { await QB.DB.banks.list(); } catch (e) { err = e; }
  eq(err && err.status, 429, '超限后适配器抛 429');
  eq(err && err.code, 'RATE_LIMITED', '超限错误码 RATE_LIMITED');
  ok(err && String(err.message).indexOf('过于频繁') >= 0, '超限消息可读');
  await rlSrv.close();
}

section('P1-05 非 JSON 响应：可读错误（状态码 + 内容类型），不把 null 当数据');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = 'http://127.0.0.1:1';
  QB.DB.init();
  const cases = [
    { label: '200 + HTML 错误页', status: 200, ctype: 'text/html', body: '<html><body><h1>登录后继续</h1></body></html>' },
    { label: '200 + 空响应体', status: 200, ctype: 'application/json', body: '' },
    { label: '502 + HTML（反代错误页）', status: 502, ctype: 'text/html', body: '<html><center>502 Bad Gateway</center></html>' }
  ];
  for (const c of cases) {
    QB.ApiAdapter.useFetch(async () => new Response(c.body, { status: c.status, headers: { 'content-type': c.ctype } }));
    let err = null;
    try { await QB.DB.banks.list(); } catch (e) { err = e; }
    ok(!!err, c.label + '：抛出错误（不再把 null 交给调用方）');
    ok(err && !(err instanceof TypeError), c.label + '：不是 TypeError');
    eq(err && err.code, 'NON_JSON_RESPONSE', c.label + '：错误码 NON_JSON_RESPONSE');
    eq(err && err.status, c.status, c.label + '：错误带 HTTP 状态码');
    ok(err && String(err.message).indexOf(String(c.status)) >= 0, c.label + '：文案含状态码');
    ok(err && String(err.message).indexOf(c.ctype) >= 0, c.label + '：文案含内容类型');
    ok(err && err.payload === null, c.label + '：不把 HTML 当载荷');
  }
  // 语义不变：正常 JSON 仍可解析；204 空响应仍返回 null（不误报非 JSON）
  QB.ApiAdapter.useFetch(async () => new Response(JSON.stringify({ items: [], total: 0 }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  eq((await QB.DB.banks.list()).length, 0, '正常 JSON 响应仍可解析');
  QB.ApiAdapter.useFetch(async () => new Response(null, { status: 204 }));
  let threw204 = null;
  try { await QB.ApiAdapter.banks.remove('none'); } catch (e) { threw204 = e; }
  ok(threw204 === null, '204 空响应仍按 null 处理（不误报非 JSON）');
  QB.ApiAdapter.useFetch(globalThis.fetch);
}

section('L-25：批量请求有界并发（不丢不重）');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = '';
  const json = (obj, status) => new Response(JSON.stringify(obj), {
    status: status || 200, headers: { 'Content-Type': 'application/json' }
  });
  const ids = Array.from({ length: 10 }, (_, i) => 'a' + i);
  let inFlight = 0;
  let peak = 0;
  const deleted = [];
  const posts = [];
  QB.ApiAdapter.useFetch(async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    inFlight++;
    if (inFlight > peak) peak = inFlight;
    await new Promise((r) => setTimeout(r, 12));
    inFlight--;
    if (method === 'GET' && /\/api\/assets$/.test(u)) return json({ items: ids });
    if (method === 'DELETE' && u.indexOf('/api/assets/') === 0) {
      deleted.push(decodeURIComponent(u.slice(u.lastIndexOf('/') + 1)));
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && /\/api\/banks\/[^/]+\/wrong$/.test(u)) {
      return json({ items: posts.map((k, i) => ({ question_key: k, added_at: i })) });
    }
    if (method === 'POST' && /\/api\/banks\/[^/]+\/wrong$/.test(u)) {
      posts.push(JSON.parse(opts.body).question_key);
      return json({ items: [] });
    }
    return json({});
  });

  const driver = QB.ApiAdapter.assetDriver();
  await driver.clear();
  eq(peak, 4, '默认并发=4（10 个资产删除请求的峰值在飞数）');
  eq(deleted.slice().sort().join(','), ids.slice().sort().join(','), '10 个资产全部删除且每个恰好一次（不丢不重）');

  QB.CONFIG.NETWORK.API_CONCURRENCY = 1;
  peak = 0; deleted.length = 0;
  await driver.clear();
  eq(peak, 1, '并发=1 时退回串行顺序（峰值在飞 1）');

  QB.CONFIG.NETWORK.API_CONCURRENCY = 99;
  peak = 0;
  await driver.clear();
  eq(peak, 8, '并发越界（99）夹到上限 8');

  QB.CONFIG.NETWORK.API_CONCURRENCY = 4;
  peak = 0;
  const qs = Array.from({ length: 6 }, (_, i) => ({ type: 'judge', question: '并发题' + i }));
  const list = await QB.ApiAdapter.progress.wrongAddMany('b1', qs);
  eq(posts.length, 6, 'wrongAddMany 发起 6 次 add（不丢）');
  eq(new Set(posts).size, 6, '6 次 add 的 question_key 互不重复');
  ok(peak >= 2 && peak <= 4, '写入并发受 API_CONCURRENCY 约束（峰值 ' + peak + ' ∈ [2,4]）');
  eq(list.length, 6, '返回值来自完成后回读的真实列表（而非最后一个并发响应）');
}

section('Q-M04：批量部分失败可续、错题重试不重复计数');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = '';
  QB.CONFIG.NETWORK.API_CONCURRENCY = 4;
  const json = (obj, status) => new Response(JSON.stringify(obj), {
    status: status || 200, headers: { 'Content-Type': 'application/json' }
  });
  const attempt = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: e }; } };

  const bankList = [{ id: 'b1', name: '库1' }, { id: 'b2', name: '库2' }, { id: 'b3', name: '库3' }];
  const wrong = new Map();   // question_key -> { question_key, wrong_count, last_event_id }
  const posted = [];         // { key, eventId }
  const deleteCalls = [];
  let failWrong = null;      // question_key -> 剩余失败次数
  let failDelete = null;     // bankId -> 剩余失败次数
  QB.ApiAdapter.useFetch(async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    if (method === 'GET' && /\/api\/banks$/.test(u)) return json({ items: bankList, total: bankList.length });
    if (method === 'POST' && /\/api\/banks\/[^/]+\/questions\/batch$/.test(u)) {
      const bankId = u.slice(u.indexOf('/banks/') + 7, u.indexOf('/questions'));
      deleteCalls.push(bankId);
      if (failDelete && failDelete[bankId] > 0) { failDelete[bankId] -= 1; throw new Error('network delete'); }
      const body = JSON.parse(opts.body || '{}');
      return json({ removed: (body.ids || []).length });
    }
    if (method === 'GET' && /\/api\/banks\/[^/]+\/wrong$/.test(u)) {
      return json({ items: Array.from(wrong.values()).map((w) => Object.assign({}, w)) });
    }
    if (method === 'POST' && /\/api\/banks\/[^/]+\/wrong$/.test(u)) {
      const body = JSON.parse(opts.body || '{}');
      posted.push({ key: body.question_key, eventId: body.event_id || null });
      if (failWrong && failWrong[body.question_key] > 0) {
        failWrong[body.question_key] -= 1;
        throw new Error('network wrong');
      }
      const cur = wrong.get(body.question_key);
      // 与参考后端同语义：同一 event_id 的重复提交是 no-op；不同批次仍 +1
      if (cur && body.event_id && cur.last_event_id === body.event_id) return json({ items: [] });
      if (cur) {
        cur.wrong_count += 1;
        if (body.event_id) cur.last_event_id = body.event_id;
      } else {
        wrong.set(body.question_key, {
          question_key: body.question_key, wrong_count: 1, last_event_id: body.event_id || null
        });
      }
      return json({ items: [] });
    }
    return json({});
  });

  const qs = Array.from({ length: 6 }, (_, i) => ({ type: 'judge', question: 'M04 题' + i }));
  const keys = qs.map((q) => QB.makeQuestionKey(q));

  // a：一条首次失败 → 只重试该条，same event_id，最终每条恰好一次
  failWrong = {};
  failWrong[keys[2]] = 1;
  const first = await attempt(() => QB.ApiAdapter.progress.wrongAddMany('b1', qs));
  eq(first.ok, true, 'M04-a 瞬时失败被重试吸收（不整批 reject）');
  const list = first.ok ? first.value : [];
  eq(list.length, 6, 'M04-a 部分失败后重试，最终 6 条全部加入');
  eq(keys.every((k) => wrong.has(k)), true, 'M04-a 每个 key 都在服务端');
  eq(keys.every((k) => wrong.has(k) && wrong.get(k).wrong_count === 1), true,
    'M04-a 重试不重复计数（每条 wrong_count=1）');
  const retried = posted.filter((p) => p.key === keys[2]);
  eq(retried.length, 2, 'M04-a 只重试失败的那一条（其余不重发）');
  ok(retried.length === 2 && !!retried[0].eventId && retried[0].eventId === retried[1].eventId,
    'M04-a 重试沿用同一 event_id');

  // b：不同批次对同一题仍按既有语义 +1（幂等键不吞掉重复记错）
  wrong.clear(); posted.length = 0; failWrong = null;
  await QB.ApiAdapter.progress.wrongAddMany('b1', [qs[0]]);
  await QB.ApiAdapter.progress.wrongAddMany('b1', [qs[0]]);
  eq(wrong.get(keys[0]).wrong_count, 2, 'M04-b 两个不同批次 → wrong_count=2（语义不变）');
  ok(posted[0].eventId !== posted[1].eventId, 'M04-b 不同批次的 event_id 不同');

  // c：永久失败 → 显式 PARTIAL_BATCH，已成功项不重发、不丢
  wrong.clear(); posted.length = 0;
  failWrong = {}; failWrong[keys[3]] = 99;
  const bad = await attempt(() => QB.ApiAdapter.progress.wrongAddMany('b1', qs));
  eq(bad.ok, false, 'M04-c 永久失败时抛错（不再整批静默）');
  eq(bad.error && bad.error.code, 'PARTIAL_BATCH', 'M04-c 错误码 PARTIAL_BATCH');
  eq(bad.error && bad.error.added, 5, 'M04-c 已成功 5 条');
  eq(bad.error && bad.error.failed && bad.error.failed.join(','), keys[3], 'M04-c 只报告失败的那一条');
  eq(posted.filter((p) => p.key === keys[3]).length, 2, 'M04-c 失败项只重试一次（合计 2 次）');
  eq(keys.filter((k) => k !== keys[3]).every((k) => posted.filter((p) => p.key === k).length === 1), true,
    'M04-c 成功项各只提交一次（不随整批重放）');

  // d：删题跨 3 库，1 库首次失败 → 自动重试后整体成功
  failDelete = { b2: 1 }; deleteCalls.length = 0;
  const del = await attempt(() => QB.ApiAdapter.questions.removeMany(['q1', 'q2']));
  eq(del.ok, true, 'M04-d 单库瞬时失败被幂等重试吸收');
  eq(del.value && del.value.removed, 6, 'M04-d removed 汇总 3 库（2×3）');
  eq(deleteCalls.filter((id) => id === 'b2').length, 2, 'M04-d 失败库 b2 被重试一次');

  // e：删题 1 库永久失败 → 带已成功条数与失败库上抛
  failDelete = { b2: 99 }; deleteCalls.length = 0;
  const delBad = await attempt(() => QB.ApiAdapter.questions.removeMany(['q1', 'q2']));
  eq(delBad.ok, false, 'M04-e 永久失败时抛错');
  eq(delBad.error && delBad.error.code, 'PARTIAL_BATCH', 'M04-e 错误码 PARTIAL_BATCH');
  eq(delBad.error && delBad.error.removed, 4, 'M04-e removed 保留另 2 库的成功结果');
  eq(delBad.error && (delBad.error.failedBanks || []).join(','), 'b2', 'M04-e 只报告失败库 b2');
  QB.ApiAdapter.useFetch(null);
}

section('L-27：作答历史只发已知字段（客户端白名单）');
{
  const ctx = await createHarness(path.resolve(__dirname, '..'));
  const { QB } = ctx;
  QB.CONFIG.DATA_BACKEND = 'api';
  QB.CONFIG.API_BASE_URL = '';
  let sent = null;
  QB.ApiAdapter.useFetch(async (url, opts) => {
    sent = JSON.parse((opts && opts.body) || '{}');
    return new Response(JSON.stringify({ id: 'h1', bank_id: sent.bank_id, created_at: 1 }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  });
  await QB.ApiAdapter.progress.historyAdd({
    id: 'h1', bankId: 'b1', bankName: '库', mode: 'exam', total: 2, correct: 1, wrong: 1,
    score: 50, accuracy: 0.5, byType: {}, durationMs: 1200, createdAt: 1, sessionId: 's1',
    evil: 'x', __proto__hack: 1
  });
  eq(Object.prototype.hasOwnProperty.call(sent, 'evil'), false, '未知字段 evil 不再上送');
  eq(Object.prototype.hasOwnProperty.call(sent, '__proto__hack'), false, '__proto__hack 同样被丢弃');
  eq(sent.bank_id, 'b1', '已知字段按契约映射（bankId → bank_id）');
  eq(sent.duration_ms, 1200, 'durationMs → duration_ms 保持原有 wire 名');
  eq(sent.sessionId, 's1', 'sessionId 维持既有 wire 键（不改请求形状）');
  await QB.ApiAdapter.progress.historyUpdate('h1', { score: 60, evil: 'y' });
  eq(Object.prototype.hasOwnProperty.call(sent, 'evil'), false, 'PATCH 同样丢弃未知字段');
  eq(Object.keys(sent).join(','), 'score', 'PATCH 只发已知字段（不夹带 id/createdAt）');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('参考后端 + api 适配器端到端测试全部通过 ✅');
}
