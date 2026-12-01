/**
 * 全量备份 / 恢复单元测试（Node）
 * 运行：node scripts/backup.test.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { QB } = await createHarness(path.resolve(__dirname, '..'));
QB.DB.init();

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;
function clearAll() { QB.Storage.keys().forEach((k) => QB.Storage.remove(k)); }

section('构建备份');
clearAll();
const bank = await QB.DB.banks.create({ name: '备份库' });
await QB.DB.questions.insertMany(bank.id, [
  { type: 'single', question: '备份题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' }
], { dedupe: false });
await QB.SRSStore.grade(bank.id, (await QB.DB.questions.list(bank.id, {})).items[0], QB.SRS.RATINGS.good, Date.now());
const beforeBankCount = (await QB.DB.banks.list()).length;

const backup = await QB.Backup.buildBackup();
eq(backup.app, 'qforge-backup', '备份标识正确');
ok(!!backup.exportedAt && backup.version, '含时间戳与版本');
const dataKeys = Object.keys(backup.data);
ok(dataKeys.indexOf('banks') >= 0, '备份含 banks');
// schema v5 备份布局折叠：per-hash 状态 → user:review:<bank> 整表，分段日志 → user:revlog 数组；
// 运行期元数据（reviewRev/清单/日志清单/迁移锁/断点映射）不进备份。逐键检查无遗漏。
const REVIEW_PREFIX = QB.KEYS.review('');
const uncovered = QB.Storage.keys().filter((k) => {
  if (dataKeys.indexOf(k) >= 0) return false;
  if (k === QB.KEYS.revlogMeta) return false;
  if (k.indexOf('user:reviewRev:') === 0) return false;
  if (k.indexOf(QB.KEYS.metaHashMap('')) === 0) return false;
  if (k === QB.KEYS.metaMigrationLock) return false;
  if (k.indexOf('user:reviewMeta:') === 0) return false;
  if (k.indexOf(REVIEW_PREFIX) === 0) {
    const rest = k.slice(REVIEW_PREFIX.length);
    const cut = rest.indexOf(':');
    if (cut < 0) return true; // 旧整表键本身必须在备份里
    return dataKeys.indexOf(QB.KEYS.review(rest.slice(0, cut))) < 0; // per-hash 状态须折叠为整表
  }
  if (k.indexOf('user:revlog:') === 0) return dataKeys.indexOf(QB.KEYS.revlog) < 0;
  if (k === QB.KEYS.revlog) return true;
  return true;
});
ok(uncovered.length === 0, '备份覆盖全部逻辑键（per-hash/分段已折叠，无遗漏：' + (uncovered.join(',') || '无') + '）');
const bankKey = Object.keys(backup.data).find((k) => k.indexOf('questions:') === 0 || k.indexOf('review:') >= 0);
ok(!!bankKey, '备份含题库/SRS 数据键');

section('WebDAV 密码脱敏（备份可安全分享，评估报告中优先级#6）');
{
  await QB.SyncDAV.saveConfig({ baseUrl: 'https://dav.example.com/', user: 'u1', pass: 's3cret', lastAt: 1 });
  const bp = await QB.Backup.buildBackup();
  const dav = bp.data[QB.KEYS.metaDav];
  ok(!!dav && dav.pass === undefined, '备份不含 WebDAV 明文密码');
  eq(dav.baseUrl, undefined, 'Q-L14-b 备份不带 WebDAV 地址（私有目录路径）');
  eq(dav.user, undefined, 'Q-L14-b 备份不带 WebDAV 账号');
  eq(dav.lastAt, 1, 'Q-L14-b 与身份无关的同步时间仍保留');
  eq(dav.passEnc, undefined, '备份不携带密码密文（C027）');
  // 本地配置不受备份脱敏影响
  eq((await QB.SyncDAV.loadConfig()).pass, 's3cret', '脱敏不改本地原配置（纯函数）');
  // redactSecrets 直接契约
  const redacted = QB.Backup.redactSecrets({ a: 1, 'meta:dav': { baseUrl: 'x', pass: 'y' } });
  eq(redacted.a, 1, 'redactSecrets：无关键原样保留');
  eq(redacted['meta:dav'].pass, undefined, 'redactSecrets：密码字段删除');
}

section('覆盖恢复');
clearAll();
eq((await QB.DB.banks.list()).length, 0, '清空后题库为 0');
const r = await QB.Backup.applyBackup(backup);
ok(r.keys >= dataKeys.length, 'applyBackup 写回键数');
eq((await QB.DB.banks.list()).length, beforeBankCount, '恢复后题库数量一致');
const qs = await QB.DB.questions.list(bank.id, {});
eq(qs.items.length, 1, '恢复后题目 1 道');
eq(qs.items[0].question, '备份题', '题目内容一致');
const srs = await QB.SRSStore.getState(bank.id, qs.items[0]);
ok(srs && srs.algo === 'fsrs' && srs.stability > 0, 'SRS（FSRS）复习状态一并恢复');

section('恢复后题目缓存失效（P2-01）');
{
  // 1) 先让整库读缓存装载旧题（模拟首页/答题已经渲染过）
  const cached = await QB.DB.loadQuestions(bank.id);
  eq(cached.items[0].question, '备份题', '恢复前：loadQuestions 缓存装载旧题');
  const revBefore = QB.DB.questions.revision();

  // 2) 造一份同题库 id、但题目内容不同的备份（直接替换分片内容，绕过题目写路径）
  const backup2 = JSON.parse(JSON.stringify(backup));
  const shardKey = QB.KEYS.questionShard(bank.id, 0);
  ok(Array.isArray(backup2.data[shardKey]) && backup2.data[shardKey].length === 1,
    '备份含题目分片键 ' + shardKey);
  backup2.data[shardKey][0].question = '恢复后的新题';

  // 3) 恢复：必须使题目写修订号递增，否则 DB.loadQuestions 会命中旧缓存
  await QB.Backup.applyBackup(backup2);
  const revAfter = QB.DB.questions.revision();
  ok(revAfter > revBefore, '恢复后题目写修订号递增（' + revBefore + ' → ' + revAfter + '）');
  const after = await QB.DB.loadQuestions(bank.id);
  eq(after.items[0].question, '恢复后的新题', '恢复后 loadQuestions 返回新题（旧缓存不命中）');
}

section('合并恢复');
clearAll();
await QB.DB.banks.create({ name: '现有库' });
QB.Storage.set('test:extra-key', { keep: true }); // 备份之外的独立数据
QB.Storage.forceSync();
await QB.Backup.applyBackup(backup, { mode: 'merge' });
ok(QB.Storage.get('test:extra-key').keep === true, '合并模式保留备份外的现有数据');
eq((await QB.DB.banks.list()).length, beforeBankCount, '同名键（banks）被备份覆盖');

section('覆盖恢复失败回滚（不再先删后写、失败即全丢）');
clearAll();
QB.Storage.setSync('roll:shared', { v: 'old' });
QB.Storage.setSync('roll:onlyOld', { keep: true });
const failingBackup = {
  app: 'qforge-backup',
  version: QB.CONFIG.VERSION,
  exportedAt: new Date().toISOString(),
  data: {
    'roll:shared': { v: 'new' },
    'roll:onlyNew': { fresh: true }
  }
};
const origRemove = QB.Storage.remove.bind(QB.Storage);
QB.Storage.remove = (k) => {
  if (k === 'roll:onlyOld') throw new Error('模拟删除多余旧键失败');
  return origRemove(k);
};
let rollThrew = false;
try { await QB.Backup.applyBackup(failingBackup); } catch (e) { rollThrew = true; }
QB.Storage.remove = origRemove;
ok(rollThrew, '恢复过程失败时错误上抛');
eq(QB.Storage.get('roll:shared') && QB.Storage.get('roll:shared').v, 'old', '已覆盖键回滚到旧值');
ok(QB.Storage.get('roll:onlyOld') && QB.Storage.get('roll:onlyOld').keep === true, '删除失败的旧键数据仍在');
eq(QB.Storage.get('roll:onlyNew', null), null, '新写入键被撤销');
clearAll();

section('P0-2 覆盖恢复：删除已生效后落盘失败，旧键必须整份恢复');
clearAll();
QB.Storage.setSync('roll2:shared', { v: 'old' });
QB.Storage.setSync('roll2:onlyOld', { keep: true });
const lateFailBackup = {
  app: 'qforge-backup',
  version: QB.CONFIG.VERSION,
  exportedAt: new Date().toISOString(),
  data: {
    'roll2:shared': { v: 'new' },
    'roll2:onlyNew': { fresh: true }
  }
};
const origForceSync = QB.Storage.forceSync.bind(QB.Storage);
// 仅在「载荷外旧键已被删除」之后再注入落盘失败，复现旧实现回滚只回写 written 的缺口
QB.Storage.forceSync = function () {
  if (QB.Storage.get('roll2:onlyOld', null) === null) {
    return Promise.reject(new Error('模拟恢复第二次落盘失败'));
  }
  return origForceSync();
};
let lateThrew = false;
try { await QB.Backup.applyBackup(lateFailBackup); } catch (e) { lateThrew = true; }
QB.Storage.forceSync = origForceSync;
ok(lateThrew, '删除后落盘失败：错误上抛');
eq(QB.Storage.get('roll2:shared') && QB.Storage.get('roll2:shared').v, 'old', '已覆盖键恢复旧值');
ok(!!(QB.Storage.get('roll2:onlyOld', null) && QB.Storage.get('roll2:onlyOld').keep === true),
  '已删除的载荷外旧键被恢复（不再丢失）');
eq(QB.Storage.get('roll2:onlyNew', null), null, '本次新写入键被撤销');
clearAll();

section('异常输入');
let threw = false;
try { await QB.Backup.applyBackup({ app: 'other', data: {} }); } catch (e) { threw = true; }
ok(threw, '非备份文件抛错');
ok(!QB.Backup.isBackup(null) && !QB.Backup.isBackup({ foo: 1 }), 'isBackup 识别非法对象');

section('跨布局转换：后端载荷识别（本地布局永不写这些无前缀键）');
const SID = 'bank_ce905f76-0267-4324-ba72-855b66883877';
const serverPure = {
  banks: [{ id: SID, name: '测试题库', description: '', category: '', created_at: 1792404921772, updated_at: 1792404921772 }],
  questions: {
    [SID]: [
      { type: 'judge', question: '串联电路中，各处的电流相等。', options: [], answer: '正确', analysis: '串联电路电流处处相等。', content_hash: '2:a777a50c', id: 'q_fe6092c2-d5a0-4544-90e6-17378147a6d9', bank_id: SID, created_at: 1792404925847, updated_at: 1792404925847 },
      { type: 'single', question: 'SQL 中用于查询数据的关键字是？', options: [{ letter: 'A', text: 'SELECT' }, { letter: 'B', text: 'UPDATE' }], answer: 'A', analysis: 'SELECT 用于查询数据。', content_hash: '2:6ca885f0', id: 'q_cf24e041-e672-4c91-a112-0aa5f10110f4', bank_id: SID, created_at: 1792404925847, updated_at: 1792404925847 },
      { type: 'fill', question: 'Python 中用于定义函数的关键字是 ______。', blanks: [{ answer: 'def', hint: '3 个字母' }], analysis: 'def 是定义函数的标准关键字。', content_hash: '2:7a5d2ae2', id: 'q_f584cad3-fc41-448e-a33f-dda195d2a6f4', bank_id: SID, created_at: 1792404925847, updated_at: 1792404925847 }
    ]
  },
  progress: {
    [SID]: {
      wrong: [{ question_key: '2:a777a50c', wrong_count: 2, last_at: 1792404964944 }],
      favorite: [{ question_key: '2:6ca885f0', added_at: 1792404964944 }],
      review: { '2:a777a50c': { algo: 'fsrs', stability: 1.5, difficulty: 4, due: 1792500000000, reps: 1, lapses: 0, state: 'review', last: 1792404964944 } }
    }
  },
  history: [{ id: 'h_1', created_at: 1792404986287, bank_id: SID, bank_name: '测试题库', mode: 'practice', total: 3, correct: 2, wrong: 0, pending: 1, score: 20, accuracy: 100, by_type: { single: { correct: 2, total: 2 } }, duration_ms: 34127, focus_leaves: 0 }],
  session: { bankId: SID, questions: [{ type: 'judge', question: 'probe', options: [], answer: 'true' }], currentIndex: 1, results: [null], mode: 'practice', updatedAt: 1792405195687 },
  revlog: [{ id: 'rl_1', t: 1792404964944, h: '2:3e133d95', r: 3, b: SID }, { id: 'rl_2', t: 1792404979879, h: '2:a2a7c32b', r: 3, b: SID }],
  weights: { global: { w: QB.FSRS.DEFAULT_W.slice(), algo: 'fsrs' }, banks: {} }
};
// 真机留档等价载荷：后端 7 键 + 本地专有 meta + 本地布局残留（缓存产物），三者混存
const serverMixed = Object.assign({}, serverPure, {
  'meta:dav': { baseUrl: 'http://127.0.0.1:8899/dav/', user: 'u' },
  'meta:theme': 'light',
  'meta:currentBank': SID,
  'meta:schemaVersion': 3,
  'user:session': null,
  [QB.KEYS.questions(SID)]: [],
  [QB.KEYS.questionsMeta(SID)]: null
});
{
  clearAll();
  const lb = await QB.DB.banks.create({ name: '本地库' });
  await QB.DB.questions.insertMany(lb.id, [{ type: 'single', question: '本地题', options: [{ letter: 'A', text: '甲' }], answer: 'A' }], { dedupe: false });
  const localPayload = (await QB.Backup.buildBackup()).data;
  ok(QB.Backup.isServerFormat(serverPure), 'isServerFormat：纯后端载荷识别为真');
  ok(QB.Backup.isServerFormat(serverMixed), 'isServerFormat：混存载荷（真机留档形态）识别为真');
  ok(!QB.Backup.isServerFormat(localPayload), 'isServerFormat：本地载荷不误判');
  ok(QB.Backup.isLocalFormat(localPayload), 'isLocalFormat：本地载荷识别为真');
  ok(!QB.Backup.isLocalFormat(serverPure), 'isLocalFormat：纯后端载荷为假');
}

section('serverToLocal：后端布局 → 本地布局（纯函数）');
{
  const out = QB.Backup.serverToLocal(serverMixed);
  const banks = out[QB.KEYS.banks];
  eq(banks.length, 1, '题库 1 个');
  eq(banks[0].name, '测试题库', '题库名保留');
  eq(banks[0].createdAt, 1792404921772, 'created_at → createdAt');
  eq(banks[0].updatedAt, 1792404921772, 'updated_at → updatedAt');
  const meta = out[QB.KEYS.questionsMeta(SID)];
  ok(!!meta && meta.v === QB.QuestionShards.META_VERSION, '写出分片清单 v3（覆盖本地残留 null）');
  eq(meta.count, 3, '清单总数 3（直读免解析）');
  eq(out[QB.KEYS.questionShard(SID, 0)].length, 3, '分片 0 含 3 题');
  const q0 = out[QB.KEYS.questionShard(SID, 0)][0];
  eq(q0.bankId, SID, 'bank_id → bankId');
  eq(q0.contentHash, '2:a777a50c', 'content_hash → contentHash');
  eq(q0.createdAt, 1792404925847, '题目时间戳转驼峰');
  const wrong = out[QB.KEYS.wrong(SID)];
  eq(wrong[0].questionKey, '2:a777a50c', 'wrong：question_key → questionKey');
  eq(wrong[0].wrongCount, 2, 'wrong：wrong_count → wrongCount');
  eq(out[QB.KEYS.favorite(SID)][0].addedAt, 1792404964944, 'favorite：added_at → addedAt');
  eq(Object.keys(out[QB.KEYS.review(SID)]).length, 1, 'review map 原样迁移');
  const h = out[QB.KEYS.history][0];
  eq(h.bankId, SID, 'history：bank_id → bankId');
  eq(h.byType.single.total, 2, 'history：by_type → byType');
  eq(h.durationMs, 34127, 'history：duration_ms → durationMs');
  eq(out[QB.KEYS.session].currentIndex, 1, 'session 走 src.session（非本地残留 null）');
  eq(out[QB.KEYS.revlog].length, 2, 'revlog 迁移');
  eq(out[QB.KEYS.metaFsrsWeights].global.w.length, QB.FSRS.DEFAULT_W.length, 'weights → meta:fsrsWeights（meta 结构原样）');
  eq(out['meta:dav'].user, 'u', '本地专有 WebDAV 配置直通');
  eq(out['meta:theme'], 'light', '本地专有主题直通');
}

section('localToServer：本地布局 → 后端布局（往返一致）');
{
  clearAll();
  const b = await QB.DB.banks.create({ name: '本地库' });
  await QB.SchedSettings.save(b, {
    requestRetention: 0.85, maximumIntervalDays: 500, learningSteps: [30, 120], leechThreshold: 6
  });
  await QB.DB.questions.insertMany(b.id, [
    { type: 'single', question: '本地题 A', options: [{ letter: 'A', text: '甲' }], answer: 'A' },
    { type: 'judge', question: '本地题 B', options: [], answer: '正确' }
  ], { dedupe: false });
  const qs = (await QB.DB.questions.list(b.id, {})).items;
  await QB.DB.progress.wrongAdd(b.id, qs[0]);
  const localPayload = (await QB.Backup.buildBackup()).data;
  // 本地布局：banks 键原样复制，bank.sched 四个新字段随备份往返
  eq(localPayload[QB.KEYS.banks][0].sched.requestRetention, 0.85, '备份：本地 banks 原样保留 sched.requestRetention');
  eq(JSON.stringify(localPayload[QB.KEYS.banks][0].sched.learningSteps), '[30,120]', '备份：本地 banks 原样保留 learningSteps');
  const s = QB.Backup.localToServer(localPayload);
  eq(s.banks.length, 1, 'banks 1 个');
  eq(s.banks[0].id, b.id, 'id 原样保留');
  eq(s.banks[0].created_at, b.createdAt, 'createdAt → created_at');
  eq(s.banks[0].sched.request_retention, 0.85, '后端布局：request_retention 随备份上行');
  eq(JSON.stringify(s.banks[0].sched.learning_steps), '[30,120]', '后端布局：learning_steps 随备份上行');
  eq(s.banks[0].sched.maximum_interval_days, 500, '后端布局：maximum_interval_days 随备份上行');
  eq(s.banks[0].sched.leech_threshold, 6, '后端布局：leech_threshold 随备份上行');
  const backLocal = QB.Backup.serverToLocal(s)[QB.KEYS.banks][0];
  eq(backLocal.sched.requestRetention, 0.85, '后端 → 本地：requestRetention 还原');
  eq(JSON.stringify(backLocal.sched.learningSteps), '[30,120]', '后端 → 本地：learningSteps 还原');
  eq(s.questions[b.id].length, 2, '题目按库归集');
  eq(s.questions[b.id][0].bank_id, b.id, '题目带 bank_id');
  ok(!!s.questions[b.id][0].content_hash, '题目带 content_hash');
  eq(s.progress[b.id].wrong[0].wrong_count >= 1, true, '错题映射为 wrong_count');
  ok(QB.Backup.isServerFormat(s), '转换结果可被后端布局识别（方向自洽）');
  // 往返：后端载荷 → 本地 → 后端，关键字段不丢
  const round = QB.Backup.localToServer(QB.Backup.serverToLocal(serverPure));
  eq(round.banks[0].created_at, serverPure.banks[0].created_at, '往返：bank created_at 不变');
  eq(round.questions[SID].length, 3, '往返：题目数不变');
  eq(round.questions[SID][0].content_hash, '2:a777a50c', '往返：content_hash 不变');
  eq(round.progress[SID].wrong[0].wrong_count, 2, '往返：wrong_count 不变');
  eq(round.history[0].duration_ms, 34127, '往返：duration_ms 不变');
  eq(round.weights.global.w.length, QB.FSRS.DEFAULT_W.length, '往返：权重 meta 不变');
  eq(round.revlog.length, 2, '往返：revlog 不变');
}

section('applyBackup 跨布局：local 后端 + 后端载荷（真机缺陷回归）');
{
  clearAll();
  await QB.Backup.applyBackup({ app: 'qforge-backup', version: QB.CONFIG.VERSION, exportedAt: new Date().toISOString(), data: serverMixed });
  const banks = await QB.DB.banks.list();
  eq(banks.length, 1, '题库恢复 1 个');
  eq(banks[0].name, '测试题库', '题库名正确');
  eq(banks[0].createdAt, 1792404921772, '题库时间戳转本地口径');
  const items = (await QB.DB.questions.list(SID, {})).items;
  eq(items.length, 3, '题目 3 道（修复前为 0 的缺陷）');
  eq(items[0].question, '串联电路中，各处的电流相等。', '题目内容一致');
  eq(items[0].bankId, SID, '题目归属本地库');
  eq((await QB.DB.progress.wrongList(SID)).length, 1, '错题本恢复');
  eq((await QB.DB.progress.favoriteList(SID)).length, 1, '收藏恢复');
  const srs = await QB.SRSStore.getState(SID, items[0]);
  ok(!!srs && srs.stability === 1.5, 'SRS 状态按 contentHash 命中');
  eq((await QB.DB.progress.historyList()).length, 1, '历史记录恢复');
  eq((await QB.DB.progress.sessionLoad()).currentIndex, 1, '会话恢复');
  eq((await QB.DB.weights.read()).global.w.length, QB.FSRS.DEFAULT_W.length, 'FSRS 权重恢复');
  eq(QB.Storage.get('meta:dav').user, 'u', 'WebDAV 配置随载荷迁移');
  eq(QB.Storage.get('progress', null), null, '后端布局键未被误写入本机');
}

section('applyBackup 跨布局：后端载荷缺本地专有偏好时保留本机现值');
{
  clearAll();
  QB.Storage.setSync('meta:theme', 'dark');
  await QB.Backup.applyBackup({ app: 'qforge-backup', version: QB.CONFIG.VERSION, exportedAt: new Date().toISOString(), data: serverPure });
  eq(QB.Storage.get('meta:theme', null), 'dark', '载荷无主题信息时不被覆盖恢复清空');
  eq((await QB.DB.questions.list(SID, {})).items.length, 3, '同时题目正常恢复');
}

section('applyBackup 跨布局：api 后端 + 本地载荷（反向转换）');
{
  clearAll();
  const b = await QB.DB.banks.create({ name: '本地库' });
  await QB.DB.questions.insertMany(b.id, [{ type: 'single', question: '本地题', options: [{ letter: 'A', text: '甲' }], answer: 'A' }], { dedupe: false });
  const localPayload = (await QB.Backup.buildBackup()).data; // 先经真 local 适配器导出
  const savedBackup = QB.DB.backup;
  const savedBackend = QB.DB.backend;
  let captured = null;
  QB.DB.backend = 'api';
  QB.DB.backup = { async import(payload, mode) { captured = { data: payload.data, mode: mode }; return { keys: Object.keys(payload.data).length, mode: mode || 'replace' }; } };
  await QB.Backup.applyBackup({ app: 'qforge-backup', version: QB.CONFIG.VERSION, exportedAt: new Date().toISOString(), data: localPayload });
  ok(!!captured, 'api 模式恢复走 DB.backup.import');
  eq(captured.data.banks[0].created_at, b.createdAt, '本地载荷被转换为后端口径（created_at）');
  eq(captured.data.questions[b.id].length, 1, '题目归集到后端 questions 映射');
  ok(!!captured.data.questions[b.id][0].content_hash, '题目字段转为 snake_case');
  eq(captured.data.history.length, 0, '后端布局 7 键齐备');
  eq(QB.Backup.isServerFormat(captured.data), true, '转换结果符合后端布局');
  // 已是后端布局的载荷在 api 模式下原样透传，不二次转换
  captured = null;
  await QB.Backup.applyBackup({ app: 'qforge-backup', version: QB.CONFIG.VERSION, exportedAt: new Date().toISOString(), data: serverPure });
  eq(captured.data.questions[SID].length, 3, '后端载荷透传未二次转换');
  QB.DB.backup = savedBackup;
  QB.DB.backend = savedBackend;
  clearAll();
}

section('跨版本降级（F3）：v5 数据 → 旧客户端兼容导出 → 新客户端恢复归一');
{
  clearAll();
  const bankId = (await QB.DB.banks.create({ name: '降级库' })).id;
  await QB.DB.questions.insertMany(bankId, [
    { type: 'single', question: '降级题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' },
    { type: 'judge', question: '降级题二', options: [], answer: '正确' }
  ], { dedupe: false });
  const items = (await QB.DB.questions.list(bankId, {})).items;
  eq(items.length, 2, '构造 2 道题');
  ok(items.every((q) => QB.isCurrentHash(q.contentHash)), '源数据使用 v3 hash');
  await QB.SRSStore.grade(bankId, items[0], QB.SRS.RATINGS.good, Date.now());
  await QB.DB.progress.wrongAdd(bankId, items[1]);
  await QB.DB.progress.favoriteToggle(bankId, items[1]);

  // 默认导出：标记 v5，旧客户端（≤4）会明确拒绝，不会半恢复
  const cur = await QB.Backup.buildBackup();
  eq(cur.schemaVersion, QB.Migration.SCHEMA_VERSION, '默认导出信封为当前 schema v' + QB.Migration.SCHEMA_VERSION);
  let highThrew = false, highMsg = '';
  try {
    await QB.Backup.applyBackup({ app: 'qforge-backup', version: 'x', schemaVersion: QB.Migration.SCHEMA_VERSION + 1, exportedAt: '', data: {} });
  } catch (e) { highThrew = true; highMsg = e.message; }
  ok(highThrew && highMsg.indexOf('高于当前客户端') >= 0, '高版本备份明确拒绝且错误可读（' + highMsg + '）');

  // 兼容导出：schema 4 + v2 hash + 旧整表布局
  const legacy = await QB.Backup.buildBackup(1700000000000, { legacy: true });
  eq(legacy.schemaVersion, 4, '兼容导出信封 schemaVersion=4');
  eq(legacy.data[QB.KEYS.metaSchema], 4, '载荷内 schema 标记降为 4');
  eq(Object.keys(legacy.data).filter((k) => k.indexOf(QB.KEYS.questions(bankId) + ':') === 0).length, 0, '旧布局无分片/清单键');
  const legacyList = legacy.data[QB.KEYS.questions(bankId)];
  eq(legacyList.length, 2, '题目折叠为单 blob');
  ok(legacyList.every((q) => /^2:[0-9a-f]{8}$/.test(q.contentHash)), '题目 hash 全部降级为 v2');
  ok(legacyList.every((q) => q.contentHash === QB.makeLegacyContentHash(q)), 'v2 hash 与旧算法逐题一致');
  const reviewTable = legacy.data[QB.KEYS.review(bankId)];
  eq(Object.keys(reviewTable).length, 1, '复习整表 1 条');
  ok(Object.keys(reviewTable).every((h) => /^2:[0-9a-f]{8}$/.test(h)), '复习状态 hash 降级为 v2');
  const legacyWrong = legacy.data[QB.KEYS.wrong(bankId)];
  eq(legacyWrong.length, 1, '错题 1 条');
  ok(/^2:[0-9a-f]{8}$/.test(legacyWrong[0].questionKey), '错题键 hash 降级为 v2');
  const legacyFav = legacy.data[QB.KEYS.favorite(bankId)];
  ok(legacyFav.length === 1 && /^2:[0-9a-f]{8}$/.test(legacyFav[0].questionKey), '收藏键 hash 降级为 v2');
  const legacyRl = legacy.data[QB.KEYS.revlog] || [];
  ok(legacyRl.length >= 1 && legacyRl.every((e) => /^2:[0-9a-f]{8}$/.test(e.h)), '复习日志 hash 降级为 v2（' + legacyRl.length + ' 条）');
  ok(!legacy.data[QB.KEYS.revlogMeta], '旧布局不含分段日志清单');
  eq(legacy.data[QB.KEYS.reviewState(bankId, 'x')], undefined, '旧布局不含 per-hash 复习键');

  // 清空后用兼容备份恢复：Migration 归一为 v3，复习/错题/收藏/日志逐项回位（无静默半恢复）
  clearAll();
  const restored = await QB.Backup.applyBackup(legacy);
  eq(restored.keys, Object.keys(legacy.data).length, '恢复写入键数与备份一致');
  eq((await QB.DB.banks.list()).length, 1, '题库恢复 1 个');
  const rItems = (await QB.DB.questions.list(bankId, {})).items;
  eq(rItems.length, 2, '题目恢复 2 道');
  ok(rItems.every((q) => QB.isCurrentHash(q.contentHash)), '恢复后 Migration 归一为 v3 hash');
  const rSrs = await QB.SRSStore.getState(bankId, rItems[0]);
  ok(!!rSrs && rSrs.reps >= 1, 'SRS 状态随 hash 重映射恢复（reps=' + (rSrs && rSrs.reps) + '）');
  eq((await QB.DB.progress.wrongList(bankId)).length, 1, '错题恢复 1 条');
  eq((await QB.DB.progress.favoriteList(bankId)).length, 1, '收藏恢复 1 条');
  eq(QB.DB.revlog.list().length, legacyRl.length, '复习日志恢复条数一致');
}

section('跨版本降级（F3）：32 位 hash 冲突拒绝导出');
{
  clearAll();
  const bankId = (await QB.DB.banks.create({ name: '冲突库' })).id;
  await QB.DB.questions.insertMany(bankId, [
    { type: 'single', question: '冲突题一', options: [{ letter: 'A', text: '甲' }], answer: 'A' },
    { type: 'single', question: '冲突题二', options: [{ letter: 'A', text: '乙' }], answer: 'B' }
  ], { dedupe: false });
  const orig = QB.makeLegacyContentHash;
  QB.makeLegacyContentHash = () => '2:00000000'; // 模拟 32 位碰撞
  let err = null;
  try { QB.Backup.toLegacyPayload(QB.Backup.readAllData()); } catch (e) { err = e; }
  QB.makeLegacyContentHash = orig;
  ok(!!err && err.message.indexOf('32 位旧 hash 下冲突') >= 0, '冲突时拒绝导出（不产出半可用文件）');
  ok(!!err && err.message.indexOf('升级旧客户端') >= 0, '错误信息给出可操作建议');
  const again = QB.Backup.toLegacyPayload(QB.Backup.readAllData());
  ok(again[QB.KEYS.questions(bankId)].every((q) => /^2:/.test(q.contentHash)), '恢复算法后正常导出');
}

section('资产恢复先写后切（P2-11）');
{
  QB.Assets.useDriver(QB.Assets.memoryDriver());
  const putOk = await QB.Assets.putEntries([{ id: 'asOld1', bytes: new Uint8Array([9, 8, 7]), mime: 'image/png' }]);
  eq(putOk.length, 1, '旧资产写入 1 条');
  ok((await QB.Assets.ids()).length === 1, '恢复前资产数量 1');
  const oldRec = await QB.Assets.get('asOld1');
  ok(!!oldRec && oldRec.bytes[0] === 9, '旧资产内容可读（byte0=9）');

  // 注入资产写失败：恢复必须整段失败，且旧资产不被先清空
  const origPut = QB.Assets.putEntries;
  QB.Assets.putEntries = async () => { throw new Error('注入资产写失败'); };
  let assetErr = null;
  try {
    await QB.Backup.restoreAssets([{ id: 'asNew1', bytes: new Uint8Array([1]), mime: 'image/png' }], 'replace');
  } catch (e) { assetErr = e; }
  QB.Assets.putEntries = origPut;
  ok(!!assetErr && assetErr.message.indexOf('注入资产写失败') >= 0, '资产写失败时恢复抛错');
  eq((await QB.Assets.ids()).length, 1, '失败后旧资产数量不变（未先清空）');
  const kept = await QB.Assets.get('asOld1');
  ok(!!kept && kept.bytes[0] === 9, '失败后旧资产仍可读');

  const n = await QB.Backup.restoreAssets([{ id: 'asNew1', bytes: new Uint8Array([1]), mime: 'image/png' }], 'replace');
  eq(n, 1, '正常恢复返回资产数');
  const afterIds = await QB.Assets.ids();
  ok(afterIds.indexOf('asNew1') >= 0, '新资产已写入');
  ok(afterIds.indexOf('asOld1') < 0, 'replace 成功后才清理旧资产');
}

section('forceSync 等待 IDB 落盘并上抛错误（P2-11）');
{
  const { createMemoryIDB } = await import('./lib/idb-memory.mjs');
  const h2 = await createHarness(path.resolve(__dirname, '..'), { indexedDB: createMemoryIDB() });
  const S2 = h2.QB.Storage;
  const Store = h2.QB.Store;
  await S2.initStore();
  await Store.migrateToIdb(Store.lsSource());
  S2.adoptStore({ mode: 'idb', records: await Store.readAll(true) });
  eq(S2.mode, 'idb', '测试切到 IDB 口径');

  let resolveBatch = null;
  const origBatch = Store.batch;
  // 延迟真实事务：证明 forceSync 在事务真正完成前不会 resolve
  Store.batch = (payload) => new Promise((resolve, reject) => {
    resolveBatch = () => origBatch.call(Store, payload).then(resolve, reject);
  });
  S2.setSync('c017:wait', { v: 1 });
  const ret = S2.forceSync();
  ok(ret && typeof ret.then === 'function', 'forceSync 返回可等待 Promise');
  let settled = false;
  (ret && typeof ret.then === 'function' ? ret : Promise.resolve())
    .then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  eq(settled, false, '事务未完成前 forceSync 不 resolve（真正等待 flush）');
  resolveBatch();
  await (ret && typeof ret.then === 'function' ? ret : Promise.resolve());
  eq(settled, true, '落盘完成后 forceSync resolve');
  const got = await Store.get('c017:wait');
  eq(got && got.v, 1, '等待结束后值已落盘');

  Store.batch = () => Promise.reject(new Error('注入 IDB 写失败'));
  S2.setSync('c017:bad', { v: 2 });
  let boom = null;
  try { await S2.forceSync(); } catch (e) { boom = e; }
  ok(!!boom && boom.message.indexOf('注入 IDB 写失败') >= 0, 'flush 失败经 forceSync 上抛（不静默吞掉）');
  Store.batch = origBatch;
}

section('数据层端口注册（R-03：L2 → L1，数据层不反向点名领域）');
{
  ok(typeof QB.LocalAdapter.hooks.schedInvalidate === 'function', 'schedInvalidate 端口已由 sched-settings 注册');
  ok(typeof QB.LocalAdapter.hooks.backup.readAllData === 'function'
    && typeof QB.LocalAdapter.hooks.backup.applyData === 'function', 'backup 端口已由 backup 模块注册');
  const saved = QB.LocalAdapter.hooks.backup;
  QB.LocalAdapter.hooks.backup = null;
  let err = null;
  try { await QB.LocalAdapter.backup.export(); } catch (e) { err = e; }
  ok(!!err && err.message.indexOf('备份模块未加载') >= 0, '端口缺失时抛可读错误（不静默返回空数据）');
  QB.LocalAdapter.hooks.backup = saved;
  ok(!!(await QB.LocalAdapter.backup.export()).data, '恢复端口后 export 正常返回 { data }');
}

section('P1-12 迁移前自动备份：未消费快照不被覆盖');
clearAll();
{
  const b1 = await QB.Backup.saveAutoBackup({ fromVersion: 5, toVersion: 7 });
  const at1 = b1.progress && b1.progress.startedAt;
  ok(!!at1, '首次采集得到快照（' + at1 + '）');
  // 模拟迁移过程中数据已被改写：此时不得用新数据覆盖尚未消费的迁移前快照
  QB.Storage.set('p1x:probe', { changed: true });
  QB.Storage.forceSync();
  const b2 = await QB.Backup.saveAutoBackup({ fromVersion: 5, toVersion: 7 });
  eq(b2.progress && b2.progress.startedAt, at1, '未消费（captured）快照复用，不覆盖');
  ok(!b2.data || b2.data['p1x:probe'] === undefined, '复用快照不含迁移中新增的数据（仍是迁移前视图）');
  await QB.Backup.markAutoBackupDone();
  const b3 = await QB.Backup.saveAutoBackup({ fromVersion: 6, toVersion: 7 });
  ok(b3.data && b3.data['p1x:probe'] !== undefined, '上次迁移已提交（migrated）后允许重新采集当前数据');
  const read = await QB.Backup.readAutoBackup();
  eq(read && read.progress && read.progress.startedAt, b3.progress.startedAt, '新快照可读（覆盖后仍可用）');
}
clearAll();

section('P1-13 合并恢复中途失败：回滚已写键并给出清单');
clearAll();
{
  QB.Storage.setSync('mg:a', { v: 'old' });
  QB.Storage.setSync('mg:b', { v: 'old' });
  const origSet = QB.Storage.set.bind(QB.Storage);
  QB.Storage.set = (k, v) => {
    if (k === 'mg:c') throw new Error('模拟合并第 3 个键写入失败');
    return origSet(k, v);
  };
  let mgErr = null;
  try {
    await QB.Backup.applyData({ 'mg:a': { v: 'new' }, 'mg:b': { v: 'new' }, 'mg:c': { v: 'new' } }, 'merge');
  } catch (e) { mgErr = e; }
  QB.Storage.set = origSet;
  ok(!!mgErr, '合并中途失败时错误上抛（不假成功）');
  eq(mgErr && mgErr.partial, true, '错误标记 partial（可恢复提示）');
  ok(/mg:a|mg:b/.test((mgErr && mgErr.message) || ''), '错误提示列出已写入键清单');
  eq(QB.Storage.get('mg:a').v, 'old', '已写键 a 回滚旧值');
  eq(QB.Storage.get('mg:b').v, 'old', '已写键 b 回滚旧值');
  eq(QB.Storage.get('mg:c', null), null, '失败键未被写入');
}
{
  const v1 = QB.Backup.validateAssets([]);
  ok(v1 && v1.ok, '空资产列表校验通过');
  const v2 = QB.Backup.validateAssets([{ id: 'a1', bytes: new Uint8Array([1, 2]), mime: 'image/png' }]);
  ok(v2 && v2.ok && v2.ids[0] === 'a1', '合法资产校验通过');
  const v3 = QB.Backup.validateAssets([{ id: 'a2' }]);
  ok(v3 && v3.ok === false && /缺少内容/.test(v3.error), '缺 bytes 的资产在恢复前被拒绝');
  const v4 = QB.Backup.validateAssets([{ bytes: new Uint8Array([1]) }]);
  ok(v4 && v4.ok === false && /缺少 id/.test(v4.error), '缺 id 的资产在恢复前被拒绝');
}
clearAll();

section('P1-14 JSON 备份体积/条目上限');
{
  const L = QB.CONFIG.LIMITS;
  ok(typeof L.BACKUP_JSON_MAX_BYTES === 'number' && L.BACKUP_JSON_MAX_BYTES > 0, '配置含 JSON 备份字节上限');
  ok(typeof L.BACKUP_MAX_KEYS === 'number' && L.BACKUP_MAX_KEYS > 0, '配置含 JSON 备份条目上限');
  // 伪造 byteLength：必须在 Uint8Array 转换前拒绝，避免先分配 64MB
  let sizeErr = null;
  try { await QB.Backup.parseBackupFile({ byteLength: (L.BACKUP_JSON_MAX_BYTES || 0) + 1 }); } catch (e) { sizeErr = e; }
  ok(!!sizeErr && /上限/.test(sizeErr.message), '超限 JSON 在解析前被拒绝（' + (sizeErr && sizeErr.message) + '）');
  const bigData = {};
  const n = (L.BACKUP_MAX_KEYS || 10000) + 1;
  for (let i = 0; i < n; i++) bigData['k' + i] = 1;
  let keyErr = null;
  try { QB.Backup.assertExportablePayload({ app: 'qforge-backup', data: bigData }); } catch (e) { keyErr = e; }
  ok(!!keyErr && /数据键/.test(keyErr.message), '导出前按条目上限拒绝（' + (keyErr && keyErr.message) + '）');
  ok(QB.Backup.assertExportablePayload({ app: 'qforge-backup', data: { a: 1 } }) === true, '正常载荷通过导出校验');
}

section('#7 资产包导出与导入共用同一上限（不允许自产不可恢复备份）');
{
  const L = QB.CONFIG.LIMITS;
  const origMax = L.BACKUP_JSON_MAX_BYTES;
  const origAll = QB.Assets.allEntries;
  const origDoc = globalThis.document;
  L.BACKUP_JSON_MAX_BYTES = 1024;
  QB.Assets.allEntries = async () => ([{ id: 'big1', bytes: new Uint8Array(4096), mime: 'image/png' }]);
  const clicks = [];
  globalThis.document = {
    createElement: () => ({ href: '', download: '', click() { clicks.push(1); } }),
    body: { appendChild() { }, removeChild() { } }
  };
  let err = null;
  let res = null;
  try { res = await QB.Backup.download('overflow.qfbk'); } catch (e) { err = e; }
  L.BACKUP_JSON_MAX_BYTES = origMax;
  QB.Assets.allEntries = origAll;
  globalThis.document = origDoc;
  ok(!!err && /超过上限/.test(err.message),
    '资产包超过导入上限时导出被拒绝（' + ((err && err.message) || '未抛错') + '）');
  ok(!!err && /分库/.test(err.message), '拒绝文案给出可执行下一步（分库/压缩图片）');
  eq(clicks.length, 0, '拒绝发生在生成下载之前（0 次点击）');
  eq(res, null, '超限时不返回可下载产物');
  let zipErr = null;
  try { await QB.Backup.parseBackupFile({ byteLength: (L.BACKUP_JSON_MAX_BYTES || 0) + 1 }); } catch (e) { zipErr = e; }
  ok(!!zipErr && !/改用 \.qfbk/.test(zipErr.message),
    '超限导入文案不再误导「改用 .qfbk」（' + ((zipErr && zipErr.message) || '') + '）');
  ok(!!zipErr && /分库|压缩|删除部分图片/.test(zipErr.message), '超限导入文案含可执行下一步');
}

section('#8 恢复导入：坏文件/坏 JSON 有可读提示，不再「点了没反应」（P1-06）');
{
  const toasts = [];
  const origUI = QB.UIRenderer;
  const origDoc = globalThis.document;
  const origFR = globalThis.FileReader;
  QB.UIRenderer = Object.assign({}, origUI, {
    toast(msg, kind) { toasts.push({ msg: String(msg), kind: kind }); },
    closeModal() { },
    openModal() { },
    confirmDialog() { return Promise.resolve(false); }
  });
  const body = { appendChild() { }, removeChild() { } };
  globalThis.document = { createElement: () => ({ type: '', accept: '', onclick: null, onchange: null, files: null, click() { } }), body: body };

  // ① 坏 JSON：解析层给出人话，不再是 SyntaxError("Unexpected token …")
  let badJson = null;
  try {
    await QB.Backup.parseBackupFile(new TextEncoder().encode('{"schema":7, broken').buffer);
  } catch (e) { badJson = e; }
  ok(!!badJson && /不是合法 JSON/.test(badJson.message), '坏 JSON 文案可读（' + ((badJson && badJson.message) || '') + '）');
  ok(!!badJson && /\.json\/\.qfbk|重新导出|未被截断/.test(badJson.message), '坏 JSON 文案给出可执行下一步');

  // ② 坏 ZIP（有 PK 头但结构损坏）
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0x41, 0x42, 0x43]);
  let badZip = null;
  try { await QB.Backup.parseBackupFile(zipBytes.buffer); } catch (e) { badZip = e; }
  ok(!!badZip && /备份包无法解析/.test(badZip.message), '坏 ZIP 文案可读（' + ((badZip && badZip.message) || '') + '）');

  // ③ 按钮路径：pickAndRestore 遇到坏文件 → toast 提示 + resolve(null)，不再 unhandled rejection
  let inputEl = null;
  globalThis.document.createElement = () => {
    inputEl = { type: '', accept: '', onclick: null, onchange: null, files: null, click() { } };
    return inputEl;
  };
  class FakeReader {
    readAsArrayBuffer() { this.result = new TextEncoder().encode('not-a-backup').buffer; this.onload(); }
  }
  globalThis.FileReader = FakeReader;
  const picking = QB.Backup.pickAndRestore();
  inputEl.files = [{ name: 'bad.json', size: 11 }];
  inputEl.onchange();
  const picked = await picking;
  globalThis.FileReader = origFR;
  globalThis.document = origDoc;
  QB.UIRenderer = origUI;
  eq(picked, null, '坏文件恢复返回 null（不抛到调用方）');
  eq(toasts.length, 1, '坏文件恢复给出 1 条提示（实测 ' + toasts.length + '）');
  eq(toasts[0] && toasts[0].kind, 'err', '提示是错误级别');
  ok(!!toasts[0] && /恢复失败/.test(toasts[0].msg), '提示文案指出「恢复失败」：' + ((toasts[0] && toasts[0].msg) || ''));
  ok(!!toasts[0] && /不是合法 JSON/.test(toasts[0].msg), '提示含可诊断原因（不是合法 JSON）');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('备份恢复单元测试全部通过 ✅');
}