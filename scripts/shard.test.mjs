/**
 * 题目库分片存储单元测试（Node）
 * 重点：单库题目按 QUESTIONS_SHARD_SIZE 切片（questions:<id>:<i> + :meta 清单），
 *   写放大收敛（单题增删改只重写所在分片）、读按需（只解析覆盖区间的分片）、
 *   total 直读清单、删库级联清分片、旧单 blob 兼容读取与 overwrite 回收高位分片。
 * 运行：node scripts/shard.test.mjs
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
const SHARD = QB.QuestionShards.SHARD_SIZE;
const K = QB.KEYS;

/** 捕获一段逻辑执行期间 QB.Storage.set 的目标键（验证写放大） */
async function capturedWrites(fn) {
  const orig = QB.Storage.set;
  const wrote = [];
  QB.Storage.set = function (k, v) { wrote.push(k); return orig.call(QB.Storage, k, v); };
  try { await fn(); } finally { QB.Storage.set = orig; }
  return wrote;
}

/** 捕获异步逻辑执行期间 QB.Storage.get 的目标键（验证读按需） */
async function capturedGetsAsync(fn) {
  const orig = QB.Storage.get;
  const got = [];
  QB.Storage.get = function (k, d) { got.push(k); return orig.call(QB.Storage, k, d); };
  try { await fn(); } finally { QB.Storage.get = orig; }
  return got;
}

/** 分片键（排除清单键） */
function shardKeysOf(bankId) {
  return QB.Storage.keys().filter((k) => k.indexOf('questions:' + bankId + ':') === 0 && !k.endsWith(':meta'));
}

function mkQ(i) {
  return {
    id: 'q-' + i, type: 'single', question: '题目' + i + '？',
    options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A', category: ''
  };
}

section('分片切分：按 QUESTIONS_SHARD_SIZE 切片并写清单');
let bank;
{
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '分片库' });
  const qs = [];
  for (let i = 0; i < SHARD * 2; i++) qs.push(mkQ(i));
  const res = await QB.DB.questions.insertMany(bank.id, qs, { dedupe: false });
  eq(res.inserted, SHARD * 2, '写入 ' + (SHARD * 2) + ' 题');
  eq(res.total, SHARD * 2, 'total 正确');

  const meta = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta.v, 3, '清单版本=3');
  eq(meta.shardSize, SHARD, '清单记录分片大小');
  eq(meta.count, SHARD * 2, '清单总数=' + (SHARD * 2));
  eq(meta.sizes.length, 2, '切成 2 片');
  eq(meta.sizes[0], SHARD, '分片 0 满');
  eq(meta.sizes[1], SHARD, '分片 1 满');
  ok(!QB.Storage.keys().includes(K.questions(bank.id)), '不再写旧单 blob 键');
  eq(shardKeysOf(bank.id).length, 2, '存在 2 个分片键');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, SHARD * 2, '全量读取完整');
}

section('追加：只重写尾分片，跨片时新建分片');
{
  const wrote = await capturedWrites(() => QB.DB.questions.create(bank.id, mkQ(9999)));
  const meta = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta.count, SHARD * 2 + 1, '追加后总数 +1');
  eq(meta.sizes.length, 3, '尾分片写满后新建第 3 片');
  eq(meta.sizes[2], 1, '新分片含 1 题');
  const wroteShards = wrote.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0);
  eq(wroteShards.filter((k) => k === K.questionShard(bank.id, 1)).length, 1, '重写了尾分片 1');
  eq(wroteShards.filter((k) => k === K.questionShard(bank.id, 0)).length, 0, '未触碰前置分片 0');
  eq((await QB.DB.questions.list(bank.id, { offset: SHARD * 2, limit: 1 })).items[0].id, 'q-9999', '追加题落在尾分片');
}

section('按需读取：只解析覆盖区间的分片');
{
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '读库' });
  const qs = [];
  for (let i = 0; i < SHARD * 2 + 40; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(bank.id, qs, { dedupe: false });

  // 区间落在分片 1：不应读取分片 0/2
  let got = await capturedGetsAsync(async () => {
    const res = await QB.DB.questions.list(bank.id, { offset: SHARD + 5, limit: 3 });
    eq(res.items[0].id, 'q-' + (SHARD + 5), 'offset 定位准确');
    eq(res.items.length, 3, 'limit 生效');
    eq(res.total, SHARD * 2 + 40, 'total 直读清单');
  });
  let shardReads = got.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0 && !k.endsWith(':meta'));
  eq(shardReads.length, 1, '仅读取 1 个分片');
  eq(shardReads[0], K.questionShard(bank.id, 1), '读取的正是区间所在分片 1');
  ok(!got.includes(K.questionShard(bank.id, 0)), '未读取前置分片 0');
  ok(!got.includes(K.questionShard(bank.id, 2)), '未读取后置分片 2');

  // 跨分片边界区间
  const cross = await QB.DB.questions.list(bank.id, { offset: SHARD - 2, limit: 4 });
  eq(cross.items.map((q) => q.id).join(','), 'q-' + (SHARD - 2) + ',q-' + (SHARD - 1) + ',q-' + SHARD + ',q-' + (SHARD + 1), '跨分片区间顺序正确');

  // 越界区间：无数据且不读任何分片
  got = await capturedGetsAsync(async () => {
    const beyond = await QB.DB.questions.list(bank.id, { offset: 100000, limit: 5 });
    eq(beyond.items.length, 0, '越界返回空');
    eq(beyond.total, SHARD * 2 + 40, '越界仍返回正确 total');
  });
  shardReads = got.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0 && !k.endsWith(':meta'));
  eq(shardReads.length, 0, '越界不读取任何分片');

  // page/size 同样按需
  const pageGot = await capturedGetsAsync(async () => {
    const pageRes = await QB.DB.questions.list(bank.id, { page: 2, size: 10 });
    eq(pageRes.items[0].id, 'q-10', 'page/size 定位准确');
    eq(pageRes.items.length, 10, 'page/size 长度正确');
    eq(pageRes.total, SHARD * 2 + 40, 'page/size total 正确');
  });
  eq(pageGot.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0 && !k.endsWith(':meta')).length, 1, 'page/size 只读取 1 个分片');
}

section('单题更新：只重写所在分片');
{
  const target = (await QB.DB.questions.list(bank.id, { offset: SHARD + 1, limit: 1 })).items[0];
  const wrote = await capturedWrites(() => QB.DB.questions.update(target.id, { question: '改后题干？' }));
  eq(wrote.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0).length, 1, '更新只写 1 个分片键');
  eq(wrote.filter((k) => k === K.questionShard(bank.id, 1)).length, 1, '写的正是所在分片 1');
  eq(QB.Storage.get(K.questionsMeta(bank.id)).count, SHARD * 2 + 40, '总数不变（更新非增删）');
  const after = await QB.DB.questions.get(target.id);
  eq(after.question, '改后题干？', '内容已更新');
  ok(QB.isCurrentHash(after.contentHash), 'contentHash 已重算');
}

section('单题删除：只重写所在分片；空分片回收');
{
  const before = (await QB.DB.questions.list(bank.id, { offset: SHARD * 2 + 39, limit: 1 })).items[0]; // 尾分片最后一题
  const wrote = await capturedWrites(() => QB.DB.questions.remove(before.id));
  const meta = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta.count, SHARD * 2 + 39, '删除后总数 -1');
  eq(meta.sizes.length, 3, '尾分片仍有 39 题，不回收');
  eq(meta.sizes[2], 39, '尾分片长度更新为 39');
  eq(wrote.filter((k) => k === K.questionShard(bank.id, 2)).length, 1, '只重写尾分片');
  eq((await QB.DB.questions.get(before.id)), null, '题目已删除');

  // 删空一个小分片 → 分片键回收、清单收缩
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '回收库' });
  for (let i = 0; i < SHARD + 3; i++) await QB.DB.questions.create(bank.id, mkQ(i));
  eq(QB.Storage.get(K.questionsMeta(bank.id)).sizes.length, 2, '两片（200+3）');
  const lastTwo = (await QB.DB.questions.list(bank.id, { offset: SHARD, limit: 3 })).items;
  await QB.DB.questions.remove(lastTwo[0].id);
  await QB.DB.questions.remove(lastTwo[1].id);
  await QB.DB.questions.remove(lastTwo[2].id);
  const meta2 = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta2.count, SHARD, '删空尾片后总数=200');
  eq(meta2.sizes.length, 1, '空分片已从清单移除');
  ok(!QB.Storage.keys().includes(K.questionShard(bank.id, 1)), '空分片键已回收');
}

section('P1-04 单题删除的读放大：只回读目标分片，不整库反序列化（M-04）');
{
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '读放大库' });
  const qs = [];
  for (let i = 0; i < SHARD * 10; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(bank.id, qs, { dedupe: false });
  eq(QB.Storage.get(K.questionsMeta(bank.id)).sizes.length, 10, '建 10 个分片（' + SHARD * 10 + ' 题）');

  const victim = (await QB.DB.questions.list(bank.id, { offset: SHARD + 5, limit: 1 })).items[0];
  const origRead = QB.Storage.readBackScoped;
  const readKeys = [];
  QB.Storage.readBackScoped = function (k, b, d) { readKeys.push(k); return origRead.call(QB.Storage, k, b, d); };
  let removedRet = null;
  try { removedRet = await QB.DB.questions.remove(victim.id); } finally { QB.Storage.readBackScoped = origRead; }
  ok(!!removedRet && removedRet.id === victim.id, '删除返回被删题目');
  const shardReads = readKeys.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0 && !k.endsWith(':meta'));
  const distinct = [...new Set(shardReads)];
  eq(distinct.length, 2, '只读 2 个分片：分片 0（定位扫描）+ 分片 1（命中/回读）（实测 ' + distinct.length + ' 个）');
  ok(distinct.indexOf(K.questionShard(bank.id, 2)) < 0, '未触碰目标之后的分片（修复前会整库 10 片全读）');
  ok(shardReads.length <= 5, '分片级读 ≤ 5 次（修复前 ≥ 12 次，实测 ' + shardReads.length + '）');
  const meta1 = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta1.count, SHARD * 10 - 1, '总数 -1');
  eq(meta1.sizes[1], SHARD - 1, '目标分片长度 -1');
  eq(meta1.sizes[9], SHARD, '其他分片长度不变');
  ok(!(await QB.DB.questions.get(victim.id)), '目标题目已删');
  eq((await QB.DB.questions.list(bank.id, { offset: SHARD * 9, limit: 1 })).items[0].id, 'q-' + (SHARD * 9 + 1), '尾分片首题前移 1 位（前序删 1 题），内容未受影响');

  // 尾分片被删空：只收缩清单 + 回收分片键，不再整库重写
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '尾片回收库' });
  for (let i = 0; i < SHARD + 1; i++) await QB.DB.questions.create(bank.id, mkQ(i));
  eq(QB.Storage.get(K.questionsMeta(bank.id)).sizes.length, 2, '两片（' + SHARD + '+1）');
  const writes = await capturedWrites(() => QB.DB.questions.remove('q-' + SHARD));
  const meta2 = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta2.sizes.length, 1, '尾片清空后清单收缩为 1 片');
  eq(meta2.count, SHARD, '总数 = ' + SHARD);
  ok(!QB.Storage.keys().includes(K.questionShard(bank.id, 1)), '尾片键已回收');
  eq(writes.filter((k) => k.indexOf('questions:' + bank.id + ':') === 0 && !k.endsWith(':meta')).length, 0,
    '不再整库重写分片（写 0 个分片键）');
  eq((await QB.DB.questions.list(bank.id, {})).items.length, SHARD, '余题仍可读');
}

section('removeMany：跨分片剔除并同步清单');
{
  QB.Storage.clearAll();
  bank = await QB.DB.banks.create({ name: '批量删库' });
  const qs = [];
  for (let i = 0; i < SHARD * 2 + 10; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(bank.id, qs, { dedupe: false });
  const victim = qs.filter((q) => q.id === 'q-5' || q.id === 'q-205' || q.id === 'q-405' || q.id === 'q-9999').map((q) => q.id);
  const res = await QB.DB.questions.removeMany(victim);
  eq(res.removed, 3, '删除 3 条（1 个不存在）');
  const meta = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta.count, SHARD * 2 + 7, '总数同步为 ' + (SHARD * 2 + 7));
  eq(meta.sizes.reduce((a, b) => a + b, 0), SHARD * 2 + 7, '各分片长度之和=总数');
  ok(!(await QB.DB.questions.get('q-205')), '分片 1 中的题已删');
}

section('overwrite：清库重写并回收高位分片');
{
  // 当前库有 3 片（200/200/7）；用 50 题覆盖 → 应只剩 1 片且旧分片键回收
  const small = [];
  for (let i = 0; i < 50; i++) small.push(mkQ(1000 + i));
  const res = await QB.DB.questions.insertMany(bank.id, small, { mode: 'overwrite', dedupe: false });
  eq(res.inserted, 50, '覆盖写入 50 题');
  eq(res.total, 50, '覆盖后 total=50');
  const meta = QB.Storage.get(K.questionsMeta(bank.id));
  eq(meta.count, 50, '清单总数=50');
  eq(meta.sizes.length, 1, '只剩 1 片');
  eq(shardKeysOf(bank.id).length, 1, '高位分片键已回收');
}

section('兼容读取：旧单 blob（无清单）仍可用，写入时迁移为分片');
{
  QB.Storage.clearAll();
  const legacyBank = await QB.DB.banks.create({ name: '旧库' });
  QB.Storage.set(K.questions(legacyBank.id), [mkQ(1), mkQ(2), mkQ(3)].map((q) => Object.assign({ bankId: legacyBank.id, contentHash: QB.makeContentHash(q) }, q)));

  eq(await QB.QuestionShards.count(legacyBank.id), 3, '无清单时总数回退旧 blob');
  eq((await QB.DB.questions.list(legacyBank.id, {})).items.length, 3, '无清单时全量读取可用');
  eq((await QB.DB.questions.list(legacyBank.id, { offset: 1, limit: 1 })).items[0].id, 'q-2', '无清单时区间读取可用');
  eq((await QB.DB.questions.get('q-3')).id, 'q-3', '无清单时 get 可用');

  // 任一写操作把旧 blob 迁移为分片
  await QB.DB.questions.create(legacyBank.id, mkQ(4));
  ok(!QB.Storage.keys().includes(K.questions(legacyBank.id)), '写入后旧 blob 键已清除');
  const meta = QB.Storage.get(K.questionsMeta(legacyBank.id));
  eq(meta.count, 4, '写入后清单总数=4');
  eq((await QB.DB.questions.list(legacyBank.id, {})).items.length, 4, '写入后全量读取含新题');
}

section('删库级联：分片与清单全清');
{
  QB.Storage.clearAll();
  const casBank = await QB.DB.banks.create({ name: '级联库' });
  const qs = [];
  for (let i = 0; i < SHARD + 5; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(casBank.id, qs, { dedupe: false });
  eq(shardKeysOf(casBank.id).length, 2, '删库前存在 2 个分片键');
  ok(QB.Storage.keys().includes(K.questionsMeta(casBank.id)), '删库前存在清单键');

  await QB.DB.banks.remove(casBank.id, { cascade: true });
  eq(shardKeysOf(casBank.id).length, 0, '分片键已全清');
  ok(!QB.Storage.keys().includes(K.questionsMeta(casBank.id)), '清单键已清');
  ok(!QB.Storage.keys().includes(K.questions(casBank.id)), '旧 blob 键已清');
  eq(await QB.QuestionShards.count(casBank.id), 0, '总数为 0');
}

section('UI 级按需加载：count 直读清单、revision 失效、loadQuestions 缓存复用');
{
  QB.Storage.clearAll();
  const uiBank = await QB.DB.banks.create({ name: '装载库' });
  const qs = [];
  for (let i = 0; i < SHARD * 2 + 7; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(uiBank.id, qs, { dedupe: false });

  // count：直读清单，不解析任何分片
  const gotCount = await capturedGetsAsync(async () => {
    eq(await QB.DB.questions.count(uiBank.id), SHARD * 2 + 7, 'count 返回总数 ' + (SHARD * 2 + 7));
  });
  eq(gotCount.filter((k) => k.indexOf('questions:' + uiBank.id + ':') === 0 && !k.endsWith(':meta')).length, 0, 'count 不解析任何分片');

  // loadQuestions：首次解析整库，二次命中缓存（同一数组实例、零分片读取）
  const first = await QB.DB.loadQuestions(uiBank.id);
  eq(first.total, SHARD * 2 + 7, 'loadQuestions total 正确');
  const again = await QB.DB.loadQuestions(uiBank.id);
  ok(again.items === first.items, '缓存命中：返回同一数组实例（不重复解析）');
  const gotHit = await capturedGetsAsync(async () => { await QB.DB.loadQuestions(uiBank.id); });
  eq(gotHit.filter((k) => k.indexOf('questions:' + uiBank.id + ':') === 0 && !k.endsWith(':meta')).length, 0, '缓存命中不读取任何分片');

  // buildIndex 复用缓存
  const idx2 = await QB.DB.buildIndex(uiBank.id);
  ok(idx2.items === first.items, 'buildIndex 复用 loadQuestions 缓存');
  eq(idx2.map.size, SHARD * 2 + 7, 'buildIndex 索引覆盖全部题目');

  // 任一写操作使修订号 +1 → 缓存失效并重读
  const rev0 = QB.DB.questions.revision();
  await QB.DB.questions.create(uiBank.id, mkQ(9000));
  eq(QB.DB.questions.revision(), rev0 + 1, 'create 后修订号 +1');
  const afterCreate = await QB.DB.loadQuestions(uiBank.id);
  ok(afterCreate.items !== first.items, '写后缓存失效：重新解析');
  eq(afterCreate.total, SHARD * 2 + 8, '写后重读含新题');

  const rev1 = QB.DB.questions.revision();
  await QB.DB.questions.update(afterCreate.items[0].id, { analysis: 'x' });
  eq(QB.DB.questions.revision(), rev1 + 1, 'update 后修订号 +1');
  const rev2 = QB.DB.questions.revision();
  await QB.DB.questions.remove(afterCreate.items[0].id);
  eq(QB.DB.questions.revision(), rev2 + 1, 'remove 后修订号 +1');

  // refresh=true 强制重读
  const forced = await QB.DB.loadQuestions(uiBank.id, { refresh: true });
  ok(forced.items !== afterCreate.items, 'refresh=true 强制重读');

  // bankId 为空安全返回
  eq((await QB.DB.loadQuestions(null)).total, 0, 'bankId 为空返回空列表');
}

section('单题删除清空中间分片：重编号，余题仍可读');
{
  QB.Storage.clearAll();
  const midBank = await QB.DB.banks.create({ name: '中间片' });
  const qs = [];
  for (let i = 0; i < SHARD * 3; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(midBank.id, qs, { dedupe: false });
  eq(QB.Storage.get(K.questionsMeta(midBank.id)).sizes.length, 3, '初始 3 片');

  // 逐题删掉中间整片（200..399）
  for (let i = SHARD; i < SHARD * 2; i++) await QB.DB.questions.remove('q-' + i);
  const meta = QB.Storage.get(K.questionsMeta(midBank.id));
  eq(meta.count, SHARD * 2, '中间片清空后 count=' + (SHARD * 2));
  eq(meta.sizes.length, 2, '剩 2 片');
  eq(meta.sizes.reduce((a, b) => a + b, 0), SHARD * 2, 'sizes 之和 = count');
  const all = (await QB.DB.questions.list(midBank.id, {})).items;
  eq(all.length, SHARD * 2, 'list 返回 ' + (SHARD * 2) + ' 题（修复前为 0）');
  eq(all[0].id, 'q-0', '首题仍为 q-0');
  eq(all[all.length - 1].id, 'q-' + (SHARD * 3 - 1), '末题仍为 q-' + (SHARD * 3 - 1));
  ok(await QB.DB.questions.get('q-' + (SHARD * 2 + 5)), '后续分片中的题可按 id 读取');
  eq(QB.QuestionShards.indexesOf(midBank.id).join(','), '0,1', '分片键重编号为连续 0,1');
  ok(QB.QuestionShards.invariant(midBank.id).ok, '不变量成立');
  eq(await QB.DB.questions.count(midBank.id), SHARD * 2, 'count 与 list 一致');
}

section('removeMany 整片删除：重编号，余题仍可读');
{
  QB.Storage.clearAll();
  const batchBank = await QB.DB.banks.create({ name: '批删整片' });
  const qs = [];
  for (let i = 0; i < SHARD * 2; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(batchBank.id, qs, { dedupe: false });
  const ids = qs.slice(0, SHARD).map((q) => q.id); // 整片 0
  const res = await QB.DB.questions.removeMany(ids);
  eq(res.removed, SHARD, '删除整片 ' + SHARD + ' 题');
  const meta = QB.Storage.get(K.questionsMeta(batchBank.id));
  eq(meta.count, SHARD, 'count=' + SHARD);
  eq(meta.sizes.length, 1, '只剩 1 片');
  const all = (await QB.DB.questions.list(batchBank.id, {})).items;
  eq(all.length, SHARD, 'list 返回 ' + SHARD + ' 题（修复前为 0）');
  eq(all[0].id, 'q-' + SHARD, '首题为原第 2 片首题');
  eq(QB.QuestionShards.indexesOf(batchBank.id).join(','), '0', '高位片已回收并重编号');
  ok(QB.QuestionShards.invariant(batchBank.id).ok, '不变量成立');
}

section('孤儿分片修复：compact 按物理索引升序重建并可读');
{
  QB.Storage.clearAll();
  const orphanBank = await QB.DB.banks.create({ name: '孤儿片' });
  const qs = [];
  for (let i = 0; i < SHARD; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(orphanBank.id, qs, { dedupe: false });
  const extra = [mkQ(9001), mkQ(9002), mkQ(9003)];
  QB.Storage.set(K.questionShard(orphanBank.id, 5), extra); // 模拟清空中间片后遗留的高位孤儿
  const inv = QB.QuestionShards.invariant(orphanBank.id);
  ok(!inv.ok, '不变量检出高位孤儿');
  eq(inv.extra.join(','), '5', 'extra 指明分片 5');
  const r = QB.QuestionShards.compact(orphanBank.id);
  eq(r.count, SHARD + 3, 'compact 合并孤儿后共 ' + (SHARD + 3) + ' 题');
  eq(QB.QuestionShards.indexesOf(orphanBank.id).join(','), '0,1', '重建为连续 0,1');
  const all = (await QB.DB.questions.list(orphanBank.id, {})).items;
  eq(all.length, SHARD + 3, 'list 返回全部 ' + (SHARD + 3) + ' 题');
  eq(all[all.length - 1].id, 'q-9003', '孤儿题目按原顺序接在尾部');
  ok(QB.QuestionShards.invariant(orphanBank.id).ok, '修复后不变量成立');
}

section('迁移 v3 → v4：启动自检修复坏清单');
{
  QB.Storage.clearAll();
  const badBank = await QB.DB.banks.create({ name: '坏清单' });
  const qs = [];
  for (let i = 0; i < SHARD * 2; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(badBank.id, qs, { dedupe: false });
  // 模拟旧缺陷终态：分片 0 被删、清单收缩为 [200]，分片 1 成为孤儿
  QB.Storage.remove(K.questionShard(badBank.id, 0));
  QB.Storage.set(K.questionsMeta(badBank.id), { v: 3, shardSize: SHARD, count: SHARD, sizes: [SHARD] });
  QB.Storage.set(K.metaSchema, 3);
  const res = await QB.Migration.run();
  eq(res.version, 7, 'schema 升到 7（v3→v4 修复后接续 v4→v5→v6→v7）');
  eq(res.repaired.repaired, 1, '修复 1 个题库');
  eq(res.repaired.questions, SHARD, '恢复 ' + SHARD + ' 题');
  const meta = QB.Storage.get(K.questionsMeta(badBank.id));
  eq(meta.v, 3, '清单版本保持 3（v4 是修复而非结构变更）');
  eq(meta.count, SHARD, '清单 count 正确');
  eq((await QB.DB.questions.list(badBank.id, {})).items.length, SHARD, '修复后可读');
  ok(QB.QuestionShards.invariant(badBank.id).ok, '修复后不变量成立');
  const again = await QB.Migration.run();
  eq(again.version, 7, '再次运行为空操作（幂等）');
}

section('C018 题目内存索引：单题 O(1) 定位、merge 去重免全量读取');
{
  QB.Storage.clearAll();
  const idxBank = await QB.DB.banks.create({ name: '索引库' });
  const qs = [];
  for (let i = 0; i < SHARD + 20; i++) qs.push(mkQ(i));
  await QB.DB.questions.insertMany(idxBank.id, qs, { dedupe: false });

  // 预热索引（首次 get 触发 O(n) 建索引，与旧实现成本同阶）
  eq((await QB.DB.questions.get('q-' + (SHARD + 5))).id, 'q-' + (SHARD + 5), '预热索引：跨分片 get 正确');

  // 负例 1：旧实现每次 get 逐库 locate（≥1 次）；索引命中后应为 0 次
  const origLocate = QB.QuestionShards.locate;
  let locateCalls = 0;
  QB.QuestionShards.locate = function () { locateCalls++; return origLocate.apply(QB.QuestionShards, arguments); };
  try {
    eq((await QB.DB.questions.get('q-3')).id, 'q-3', '命中索引：get 返回正确题目');
    eq((await QB.DB.questions.get('q-' + (SHARD + 10))).id, 'q-' + (SHARD + 10), '命中索引：跨分片 get 正确');
  } finally { QB.QuestionShards.locate = origLocate; }
  eq(locateCalls, 0, '命中索引时不再调用 locate（旧实现每次 ≥1 次）');

  // 负例 2：旧实现 merge 导入前后各 1 次 readAll（去重基线 + 落盘回读）；应降为 0 次
  const origReadAll = QB.QuestionShards.readAll;
  let readAllCalls = 0;
  QB.QuestionShards.readAll = function () { readAllCalls++; return origReadAll.apply(QB.QuestionShards, arguments); };
  let dupRes;
  try {
    dupRes = await QB.DB.questions.insertMany(idxBank.id, qs, { dedupe: true, mode: 'merge' });
  } finally { QB.QuestionShards.readAll = origReadAll; }
  eq(readAllCalls, 0, '重复导入去重不触发全量 readAll（旧实现 2 次）');
  eq(dupRes.duplicates, qs.length, '重复题全部判重（' + qs.length + '）');
  eq(dupRes.inserted, 0, '重复导入不新增题目');
  eq(dupRes.total, qs.length, '重复导入总数不变');

  // merge 新增后再次导入同题 → 判重（哈希集合覆盖新写入题）
  await QB.DB.questions.insertMany(idxBank.id, [mkQ(7777)], { dedupe: true, mode: 'merge' });
  const again = await QB.DB.questions.insertMany(idxBank.id, [mkQ(7777)], { dedupe: true, mode: 'merge' });
  eq(again.duplicates, 1, 'merge 新增题再次导入被判重');
  eq(again.total, qs.length + 1, 'merge 新增后 total = 原有 + 1');

  // 负例 3：update 只改分片内内容、位置不变；旧 get 仍走 locate（≥1 次）
  const updId = 'q-' + (SHARD + 8);
  await QB.DB.questions.update(updId, { question: '索引更新后题干？' });
  let locateCalls2 = 0;
  QB.QuestionShards.locate = function () { locateCalls2++; return origLocate.apply(QB.QuestionShards, arguments); };
  try {
    eq((await QB.DB.questions.get(updId)).question, '索引更新后题干？', 'update 后 get 内容正确');
  } finally { QB.QuestionShards.locate = origLocate; }
  eq(locateCalls2, 0, 'update 不使索引位置失效（0 次 locate）');

  // 删除使同片后续题目位置前移：索引必须失效（旧实现无索引，天然正确；新实现防回归）
  await QB.DB.questions.remove('q-2');
  eq(await QB.DB.questions.get('q-2'), null, '删除后 get 返回 null');
  eq((await QB.DB.questions.get('q-4')).id, 'q-4', '删除导致同片位置前移，余题仍正确可读');
  eq((await QB.DB.questions.get('q-' + (SHARD + 1))).id, 'q-' + (SHARD + 1), '删除后跨分片读取正确');

  // removeMany 同样使索引失效
  await QB.DB.questions.removeMany(['q-6', 'q-' + (SHARD + 2)]);
  eq((await QB.DB.questions.get('q-7')).id, 'q-7', 'removeMany 后索引失效，余题读取正确');
}

section('P0-3 跨标签 append：并发追加取并集，不互相覆盖');
{
  const raw = new Map();
  const ROOT = path.resolve(__dirname, '..');
  const H1 = await createHarness(ROOT, { raw: raw });
  H1.QB.DB.init();
  const b = await H1.QB.DB.banks.create({ name: '并发追加库' });
  const H2 = await createHarness(ROOT, { raw: raw });
  H2.QB.DB.init();
  const a = [mkQ(101)];
  const a2 = [mkQ(102)];
  const c = [mkQ(103), mkQ(104)];
  await H1.QB.DB.questions.insertMany(b.id, a, { dedupe: false });
  // H2 先读取一次完成缓存预热；随后 H1 再写入时 H2 尚未收到跨标签事件（并发窗口）
  eq((await H2.QB.DB.questions.list(b.id, {})).items.length, 1, '预热：H2 看到 1 题');
  await H1.QB.DB.questions.insertMany(b.id, a2, { dedupe: false });
  await H2.QB.DB.questions.insertMany(b.id, c, { dedupe: false });
  const H3 = await createHarness(ROOT, { raw: raw });
  H3.QB.DB.init();
  const list = (await H3.QB.DB.questions.list(b.id, {})).items;
  const ids = list.map((q) => q.id).sort();
  eq(list.length, 4, '两标签交错追加后为并集（实际 ' + list.length + ' 题）');
  eq(ids.join(','), ['q-101', 'q-102', 'q-103', 'q-104'].sort().join(','), '并集包含双方题目 id');
  eq(await H3.QB.DB.questions.count(b.id), 4, '清单 count 与并集一致');
}

section('P0-4 insertMany 失败原子回退：不误删并发新增、去重索引不污染');
{
  const raw = new Map();
  const ROOT = path.resolve(__dirname, '..');
  const H1 = await createHarness(ROOT, { raw: raw });
  H1.QB.DB.init();
  const b = await H1.QB.DB.banks.create({ name: '原子回退库' });
  const H2 = await createHarness(ROOT, { raw: raw });
  H2.QB.DB.init();
  await H1.QB.DB.questions.insertMany(b.id, [mkQ(201)], { dedupe: false });
  eq((await H2.QB.DB.questions.list(b.id, {})).items.length, 1, '预热：H2 看到 1 题');
  // 另一标签并发追加（H2 尚未收到事件）
  await H1.QB.DB.questions.insertMany(b.id, [mkQ(202)], { dedupe: false });

  const origForce = H2.QB.Storage.forceSync.bind(H2.QB.Storage);
  let failOnce = true;
  H2.QB.Storage.forceSync = function () {
    if (failOnce) { failOnce = false; throw new Error('injected persist failure'); }
    return origForce();
  };
  let threw = false;
  try { await H2.QB.DB.questions.insertMany(b.id, [mkQ(203)]); } catch (e) { threw = true; }
  H2.QB.Storage.forceSync = origForce;
  ok(threw, '落盘失败时 insertMany 抛错');

  const H3 = await createHarness(ROOT, { raw: raw });
  H3.QB.DB.init();
  const after = (await H3.QB.DB.questions.list(b.id, {})).items;
  const ids = after.map((q) => q.id).sort();
  eq(ids.join(','), 'q-201,q-202', '回滚只撤销本批 q-203，保留另一标签并发新增的 q-202');

  const retry = await H2.QB.DB.questions.insertMany(b.id, [mkQ(203)]);
  eq(retry.inserted, 1, '重试同批成功插入（去重索引未被失败批次污染）');
  eq(retry.duplicates, 0, '重试不误判为重复');
  const H4 = await createHarness(ROOT, { raw: raw });
  H4.QB.DB.init();
  eq((await H4.QB.DB.questions.list(b.id, {})).items.length, 3, '最终并集 3 题');
}

section('P1-4b 跨标签题目变更：读缓存随信号失效');
{
  const raw = new Map();
  const ROOT = path.resolve(__dirname, '..');
  const H1 = await createHarness(ROOT, { raw: raw });
  H1.QB.DB.init();
  const b = await H1.QB.DB.banks.create({ name: '跨标签读缓存库' });
  const H2 = await createHarness(ROOT, { raw: raw });
  H2.QB.DB.init();
  await H1.QB.DB.questions.insertMany(b.id, [mkQ(301)], { dedupe: false });
  // 预热 H2 的 loadQuestions 读缓存
  eq((await H2.QB.DB.loadQuestions(b.id)).items.length, 1, '预热：H2 读缓存 1 题');
  const revBefore = H2.QB.DB.questions.revision();

  await H1.QB.DB.questions.insertMany(b.id, [mkQ(302)], { dedupe: false });
  // 模拟另一标签的 storage 事件（分片 + 清单同轮到达）
  const shardVal = H1.QB.Storage.get(K.questionShard(b.id, 0));
  const metaVal = H1.QB.Storage.get(K.questionsMeta(b.id));
  H2.QB.Storage._handleExternalChange({ key: 'qb:' + K.questionShard(b.id, 0), newValue: JSON.stringify(shardVal) });
  H2.QB.Storage._handleExternalChange({ key: 'qb:' + K.questionsMeta(b.id), newValue: JSON.stringify(metaVal) });
  await Promise.resolve(); // 信号按微任务合并派发

  ok(H2.QB.DB.questions.revision() > revBefore, '收到题目变更信号后写修订号推进（缓存失效）');
  const loaded = await H2.QB.DB.loadQuestions(b.id);
  eq(loaded.items.length, 2, '不再命中旧读缓存，读到新题');
  eq(loaded.total, 2, 'total 与磁盘一致');
}

section('#8 本地题目更新遵循 baseUpdatedAt（与 api 409 同形）');
{
  QB.Storage.clearAll();
  const b = await QB.DB.banks.create({ name: '乐观并发库' });
  await QB.DB.questions.insertMany(b.id, [mkQ(401)], { dedupe: false });
  const q = (await QB.DB.questions.list(b.id, {})).items[0];
  let err = null;
  try {
    await QB.DB.questions.update(q.id, { question: '旧基准覆盖' }, { baseUpdatedAt: Number(q.updatedAt) - 1 });
  } catch (e) { err = e; }
  ok(!!err && err.status === 409 && err.code === 'CONFLICT', '过期 baseUpdatedAt 被拒绝为 409 CONFLICT');
  eq((await QB.DB.questions.get(q.id)).question, q.question, '冲突时未写入题干');
  const updated = await QB.DB.questions.update(q.id, { question: '新基准写入' }, { baseUpdatedAt: q.updatedAt });
  eq(updated.question, '新基准写入', '基准一致时正常更新');
}

section('#11 双标签更新/删除同一分片不丢改动');
{
  const root = path.resolve(__dirname, '..');
  const raw = new Map(); // 两个 harness 共享底层存储 = 两个标签
  const H1 = await createHarness(root, { raw });
  H1.QB.DB.init();
  const H2 = await createHarness(root, { raw });
  H2.QB.DB.init();
  const H3 = await createHarness(root, { raw }); // 第三方只读，验证磁盘权威值
  H3.QB.DB.init();

  const b = await H1.QB.DB.banks.create({ name: '双标签库' });
  await H1.QB.DB.questions.insertMany(b.id, [mkQ(501), mkQ(502)], { dedupe: false });
  // H2 先读一次，建立本页分片缓存（此后 H1 的写入不会自动进入 H2 缓存）
  H2.QB.Storage.get(K.questionShard(b.id, 0), []);

  await H1.QB.DB.questions.update('q-501', { question: 'A改' });
  await H2.QB.DB.questions.update('q-502', { question: 'B改' });
  const afterUpdate = await H3.QB.DB.questions.list(b.id, {});
  const u501 = afterUpdate.items.find((q) => q.id === 'q-501');
  const u502 = afterUpdate.items.find((q) => q.id === 'q-502');
  eq(u501 && u501.question, 'A改', 'A 的更新未被 B 的过期分片覆盖');
  eq(u502 && u502.question, 'B改', 'B 自己的更新正常落盘');

  // 删除：H2 缓存已包含 A 的修改；H1 再改 q-502 后，H2 删除 q-501 不得回滚 q-502
  await H1.QB.DB.questions.update('q-502', { question: 'A二次改' });
  H2.QB.Storage.get(K.questionShard(b.id, 0), []); // 仍是 A 二次改之前的缓存
  const removed = await H2.QB.DB.questions.remove('q-501');
  ok(!!removed && removed.id === 'q-501', '删除命中目标题');
  const H4 = await createHarness(root, { raw }); // H3 缓存已过期：删除后再开一个只读视图验权威值
  H4.QB.DB.init();
  const afterRemove = await H4.QB.DB.questions.list(b.id, {});
  eq(afterRemove.items.filter((q) => q.id === 'q-501').length, 0, 'q-501 已删除');
  const r502 = afterRemove.items.find((q) => q.id === 'q-502');
  eq(r502 && r502.question, 'A二次改', '删除时未把他人更新回滚掉');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('题目库分片存储单元测试全部通过 ✅');
}
