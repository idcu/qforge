/**
 * FSRS 参数优化器单元测试（纯函数，Node）
 * 覆盖：revlog 采集/FIFO、序列构造、训练门控（100 样本/3 again/3 档位）、
 * 合成日志上优化后 logloss 严格下降、采纳改善阈值 0.2%、确定性、恢复默认。
 * 运行：node scripts/fsrs-opt.test.mjs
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
function approx(a, b, eps, l) { ok(Math.abs(a - b) <= eps, l, '（期望≈ ' + b + '，实际 ' + a + '）'); }
const DAY = 24 * 3600 * 1000;
const O = QB.FSRSOpt;
let STRONG_LOG = null; // 强信号合成夹具（留出集门控可采纳），作用域 section 复用

function clearOpt() {
  // schema v5：日志为分段布局（user:revlog:<i>），仅删旧整表键不再清空数据
  QB.Storage.remove(QB.KEYS.revlog);
  QB.RevlogStore.clear();
  QB.Storage.remove(QB.KEYS.metaFsrsWeights);
}

/* mulberry32 确定性随机 */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 用给定"真实权重"模拟用户复习日志 */
function simulate(revLog, wTrue, opts) {
  opts = opts || {};
  const rand = rng(opts.seed || 42);
  const cards = opts.cards || 400;
  const maxReviews = opts.maxReviews || 4;
  const t0 = Date.UTC(2026, 0, 1);
  for (let c = 0; c < cards; c++) {
    let state = null;
    let t = t0 + c * 1000;
    const h = 'sim' + c;
    for (let i = 0; i < maxReviews; i++) {
      let r;
      if (state === null) {
        // 首次评分：2/3/4 三档加权
        const x = rand();
        r = x < 0.25 ? 2 : (x < 0.8 ? 3 : 4);
      } else {
        const interval = state.stability;
        const factor = 0.4 + rand() * 1.4;
        const dt = interval * factor;
        t += dt * DAY;
        // 模拟"真实用户"在 wTrue 下的保留率：衰减由 wTrue[20] 决定，须传 wTrue 保持一致
        const R = QB.FSRS.powerDecay(dt, state.stability, wTrue);
        const remembered = rand() < R;
        if (!remembered) { r = 1; }
        else {
          const x = rand();
          r = x < 0.25 ? 2 : (x < 0.85 ? 3 : 4);
        }
      }
      state = QB.FSRS.review(state, r, t, wTrue);
      revLog.push({ t: Math.round(t), h: h, r: r });
    }
  }
}

section('revlog 读写与 FIFO');
clearOpt();
await O.appendLog([{ t: 1, h: 'a', r: 3 }, { t: 2, h: 'b', r: 1 }]);
{
  const log = await O.readLog();
  eq(log.length, 2, '追加 2 条');
  eq(log[0].h, 'a', '按时间顺序保留');
  ok(log[0].id && log[0].t === 1, '自动补 id 与时间戳');
}
// FIFO 上限
const big = [];
for (let i = 0; i < O.LOG_LIMIT + 50; i++) big.push({ t: 1000 + i, h: 'x', r: 3 });
await O.appendLog(big);
ok((await O.readLog()).length === O.LOG_LIMIT, 'revlog FIFO 裁剪到 ' + O.LOG_LIMIT);
clearOpt();

section('按题库训练数据隔离（revlog.b 作用域，评估报告中优先级#4）');
{
  const bankA = 'bank-scope-a', bankB = 'bank-scope-b';
  const mk = (n, prefix, b) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      out.push({ t: 1, h: prefix + i, r: 3, b: b });
      out.push({ t: 2, h: prefix + i, r: 1, b: b }); // 每题 2 条 → 1 个相邻样本
    }
    return out;
  };
  await O.appendLog(mk(2, 'a', bankA));   // 库A：2 样本
  await O.appendLog(mk(50, 'b', bankB));  // 库B：50 样本
  await O.appendLog([{ t: 1, h: 'legacy', r: 3 }, { t: 2, h: 'legacy', r: 1 }]); // 旧版无 b 日志
  eq((await O.readLogForScope(bankA)).length, 4, 'readLogForScope：库A 4 条');
  eq((await O.readLogForScope(bankB)).length, 100, 'readLogForScope：库B 100 条');
  eq((await O.readLog()).length, 106, '全局 106 条（4+100+2 旧无 b）');
  ok((await O.readLogForScope(bankA)).every((e) => e.b === bankA), '库A 严格只含本库（不含库B/旧日志）');
  ok(!(await O.readLogForScope(bankA)).some((e) => e.h === 'legacy'), '旧无 b 日志不静默归入题库');
  eq((await O.train(null, bankA)).samples, 2, 'train(bankA) 样本 2（修复前读全局=53）');
  eq((await O.train(null, bankB)).samples, 50, 'train(bankB) 样本 50');
  eq((await O.train()).samples, 53, 'train() 全局样本 53（含旧无 b）');
  // trainAsync 同一作用域过滤（compute 注入捕获实际入参，不走 Worker）
  let seen = null;
  await O.trainAsync(bankB, {
    env: { protocol: 'file:', hasWorker: false },
    compute(log) { seen = log; return { ok: false, reason: 'spy', samples: 0 }; }
  });
  eq(seen && seen.length, 100, 'trainAsync(bankB) 传入 compute 的日志仅库B 100 条');
  clearOpt();
}

section('序列构造');
{
  const seqs = O.buildSequences([
    { t: 3, h: 'q1', r: 3 }, { t: 1, h: 'q1', r: 2 }, { t: 2, h: 'q2', r: 1 }
  ]);
  eq(seqs.length, 1, '只有 1 道题有 ≥2 次评分');
  eq(seqs[0].ratings.join(','), '2,3', '同题按时间排序');
  eq(O.countSamples(seqs), 1, '样本对 = n-1');
  eq(O.sampleSequences([seqs[0]], 10).length, 1, '抽样不超过总数');
}

section('训练门控（100 / 3 again / 3 档位）');
clearOpt();
{
  const r1 = await O.train();
  ok(!r1.ok && /样本不足/.test(r1.reason), '空日志：样本不足');
  eq(r1.samples, 0, '样本数 0');
}
{
  const log = [];
  // 120 个样本但全部 good（无 again、单档位）
  for (let i = 0; i < 120; i++) log.push({ t: i * DAY, h: 'g' + i, r: 3 }, { t: (i + 1) * DAY, h: 'g' + i, r: 3 });
  const r2 = await O.train(log);
  ok(!r2.ok && /又忘了|档位/.test(r2.reason), '单档位无失败信号：拒绝（' + r2.reason + '）');
}
{
  const log = [];
  // 80 样本（<100），含 again 与多档位
  for (let i = 0; i < 80; i++) {
    const r = i % 3 === 0 ? 1 : (i % 3 === 1 ? 2 : 3);
    log.push({ t: i * DAY, h: 's' + i, r: 3 }, { t: (i + 1) * DAY, h: 's' + i, r: r });
  }
  const r3 = await O.train(log);
  ok(!r3.ok && /样本不足/.test(r3.reason), '样本 80 < 100：拒绝');
}

section('合成日志：留出集门控下优化仍被采纳');
{
  clearOpt();
  // 可解释的显著偏离真权重：初始稳定度×1.5、难度更新 w6×0.5、召回增长×1.3、hard 惩罚×0.6。
  // 说明：旧夹具用 ±40% 随机扰动，在 FSRS-6 下留出集改善仅 0.04%（与噪声不可分辨，且加大迭代反而更差
  // → 属夹具信号不足而非优化器缺陷）。改为「刻意显著偏离」的可解释真权重，确保夹具本身有可采纳的学习信号。
  const wTrue = QB.FSRS.DEFAULT_W.map((v, i) => (
    i < 4 ? v * 1.5 : (i === 6 ? v * 0.5 : (i >= 8 && i <= 10 ? v * 1.3 : (i === 15 ? v * 0.6 : v)))
  ));
  const revlog = [];
  simulate(revlog, wTrue, { seed: 777, cards: 800, maxReviews: 5 });
  STRONG_LOG = revlog;
  const diag = await O.diagnose(revlog);
  ok(diag.samples > 3000, '合成日志样本充足（' + diag.samples + '）');
  ok(diag.again >= 3 && diag.ratingKinds >= 3, '含失败样本与多档位（again=' + diag.again + '）');
  const r = await O.train(STRONG_LOG);
  ok(r.ok, '训练被采纳：' + (r.ok ? '留出集改善 ' + (r.improvement * 100).toFixed(1) + '%' : r.reason));
  if (r.ok) {
    eq(r.gateBasis, 'holdout', '门控基于独立留出集（不再训练集自证）');
    ok(r.holdoutSamples > 0, '留出样本数 ' + r.holdoutSamples);
    ok(r.improvement >= 0.002, '留出改善 ≥ 0.2%（实际 ' + (r.improvement * 100).toFixed(2) + '%）');
    ok(r.loss < r.defaultLoss, '留出 loss < 默认 holdout loss（' + r.loss.toFixed(4) + ' < ' + r.defaultLoss.toFixed(4) + '）');
    ok(isFinite(r.trainLoss) && isFinite(r.defaultTrainLoss), '同时返回训练集 loss 供排查');
    // optimize 返回权重与其声称的训练 loss 自洽（历史最佳快照，非最后一轮）
    const trainSeqs = O.buildSequences(revlog).filter((_, i) => i % 5 !== 0);
    approx(Core_loss(r.weights, trainSeqs), r.trainLoss, 1e-9, '采纳权重的训练 loss=历史最低（权重/loss 自洽）');
    // 已落盘且后续读取生效
    const saved = await O.getWeightsMeta();
    ok(!!saved && Math.abs((await O.getActiveWeights())[0] - r.weights[0]) < 1e-9, '个性化权重已保存并读取');
    eq(saved.gateBasis, 'holdout', 'meta 记录门控口径');
    // 确定性：同样日志再训练结果一致
    await O.resetWeights();
    const r2 = await O.train(revlog);
    ok(r2.ok && Math.abs(r2.loss - r.loss) < 1e-9, '相同日志训练结果确定');
    // L-12：主线程分片与同步实现共用同一生成器，结果与权重必须逐项相同（少迭代夹具，避免拖慢套件）
    const syncShort = QB.FSRSTrainCore.computeTrain(revlog, { iterations: 2 });
    const slicedShort = await QB.FSRSTrain.runSliced(revlog, { iterations: 2 }, 4);
    eq(JSON.stringify(slicedShort), JSON.stringify(syncShort), '分片训练与同步训练结果逐字段一致');
    ok(slicedShort.ok && slicedShort.weights.every((v, i) => v === syncShort.weights[i]), '分片与同步权重逐项差 0');
    await O.resetWeights();
    ok(!(await O.getWeightsMeta()), '恢复默认后清除个性化权重');
  }
}

// 直接重算权重在训练序列上的 NLL（Core.loss 不直接导出，借 computeTrain 同源函数）
function Core_loss(weights, seqs) {
  return QB.FSRSTrainCore.loss(weights, seqs);
}

section('无显著改善时保留默认（不写盘）');
{
  clearOpt();
  // 直接用默认权重生成的日志：默认权重已最优，优化改善应很小（通常被 0.2% 门控拒绝）
  const revlog = [];
  simulate(revlog, QB.FSRS.DEFAULT_W, { seed: 202, cards: 300, maxReviews: 3 });
  const before = await O.getWeightsMeta();
  const beforeW = await O.getActiveWeights();
  const r = await O.train(revlog);
  const after = await O.getWeightsMeta();
  const afterW = await O.getActiveWeights();
  // H-08：以前是「if 拒绝 → 查原因；else → 查改善」二选一都算过，且从不比较权重。
  // 现在两个分支都各自给出可失败的事实断言，并统一校验「拒绝 = 权重逐字节未变」。
  if (!r.ok) {
    ok(/0\.2%|改善/.test(r.reason), '无显著改善：给出保留默认的原因');
    eq(JSON.stringify(after), JSON.stringify(before), '拒绝时权重元数据未变（确实没写盘）');
    eq(JSON.stringify(afterW), JSON.stringify(beforeW), '拒绝时活动权重逐字节未变');
    eq(JSON.stringify(afterW), JSON.stringify(QB.FSRS.DEFAULT_W), '拒绝时活动权重仍是默认值');
  } else {
    ok(r.improvement >= 0.002, '若采纳则改善确实达标');
    ok(JSON.stringify(after) !== JSON.stringify(before), '采纳时权重元数据确实变化（写盘生效）');
    ok(JSON.stringify(afterW) !== JSON.stringify(beforeW), '采纳时活动权重确实换成了新值');
  }
  clearOpt();
}

section('活动权重接入评分');
{
  clearOpt();
  const b = await QB.DB.banks.create({ name: '权重接入库' });
  const q = { type: 'single', question: '权重接入题', options: [{ letter: 'A', text: '对' }, { letter: 'B', text: '错' }], answer: 'A' };
  await QB.DB.questions.create(b.id, q);
  const qa = (await QB.DB.questions.list(b.id, {})).items[0];
  await QB.SRSStore.grade(b.id, qa, QB.SRS.RATINGS.good, Date.UTC(2026, 0, 1));
  ok((await O.readLog()).length >= 1, 'grade 写入 revlog');
  clearOpt();
}

section('按题库 preset：优先级、隔离、旧结构兼容');
{
  clearOpt();
  const wg = QB.FSRS.DEFAULT_W.map((v, i) => i === 0 ? v + 0.1 : v);
  const wb = QB.FSRS.DEFAULT_W.map((v, i) => i === 2 ? v + 0.2 : v);

  // 旧版本 {w,...} 单组结构自动归一为全局
  QB.Storage.set(QB.KEYS.metaFsrsWeights, { w: wg, trainedAt: 1, samples: 200 });
  ok(Math.abs((await O.getActiveWeights('bankX'))[0] - wg[0]) < 1e-9, '旧结构：题库读到全局权重');
  ok(!!(await O.getWeightsMeta()) && !(await O.getWeightsMeta('bankX')), '旧结构：全局有 meta、题库无 preset');
  clearOpt();

  // 全局 + 题库 preset：题库优先，其余题库回退全局
  await O.saveWeights(wg, { samples: 200, improvement: 0.01 });
  await O.saveWeights(wb, { samples: 150, improvement: 0.02 }, 'bankA');
  ok(Math.abs((await O.getActiveWeights('bankA'))[2] - wb[2]) < 1e-9, 'bankA 用本题库 preset');
  ok(Math.abs((await O.getActiveWeights('bankB'))[0] - wg[0]) < 1e-9, 'bankB 回退全局');
  eq((await O.getWeightsMeta('bankA')).samples, 150, 'bankA meta 读取正确');
  eq((await O.getWeightsMeta()).samples, 200, '全局 meta 不受题库 preset 影响');

  // 删题库 preset：回退全局；删全局：键清空回官方默认
  await O.resetWeights('bankA');
  ok(!(await O.getWeightsMeta('bankA')), '题库 preset 可单独删除');
  ok(Math.abs((await O.getActiveWeights('bankA'))[0] - wg[0]) < 1e-9, '删除后回退全局');
  await O.resetWeights();
  ok(!(await O.getWeightsMeta()), '全局删除后无 meta');
  eq(JSON.stringify(await O.getActiveWeights('bankA')), JSON.stringify(QB.FSRS.DEFAULT_W), '回官方默认权重');
}

section('训练可写入题库作用域（按库 revlog 隔离 + 留出门控）');
{
  clearOpt();
  // 复用强信号夹具：本 section 只验证保存作用域，不再赌随机数据分布
  const r = await O.train(STRONG_LOG, 'bankPreset');
  ok(r.ok, '题库作用域训练被采纳：' + (r.ok ? '改善 ' + (r.improvement * 100).toFixed(1) + '%' : r.reason));
  ok(!!(await O.getWeightsMeta('bankPreset')), 'bankPreset 有 meta');
  ok(!(await O.getWeightsMeta()), '全局 meta 仍为空（样本与权重作用域分离）');
  ok(Math.abs((await O.getActiveWeights('bankPreset'))[0] - r.weights[0]) < 1e-9, 'bankPreset 活动权重=训练结果');
  ok(Math.abs((await O.getActiveWeights('otherBank'))[0] - QB.FSRS.DEFAULT_W[0]) < 1e-9, '其他题库仍用官方默认');
  clearOpt();
}

section('preset 权重经 grade 端到端生效（srs-store 接线）');
{
  clearOpt();
  const bA = await QB.DB.banks.create({ name: 'preset 库 A' });
  const bB = await QB.DB.banks.create({ name: 'preset 库 B' });
  await QB.DB.questions.insertMany(bA.id, [{ type: 'judge', question: 'preset A 题', options: [], answer: '正确' }], { dedupe: false });
  await QB.DB.questions.insertMany(bB.id, [{ type: 'judge', question: 'preset B 题', options: [], answer: '正确' }], { dedupe: false });
  const qA = (await QB.DB.questions.list(bA.id, {})).items[0];
  const qB = (await QB.DB.questions.list(bB.id, {})).items[0];

  // 给 bA 一组显著不同的权重（w2 即 good 初始稳定度 2.4 → 4.8）
  const wA = QB.FSRS.DEFAULT_W.map((v, i) => (i === 2 ? 4.8 : v));
  await O.saveWeights(wA, { samples: 300, improvement: 0.01, scope: 'bank' }, bA.id);

  const T = Date.UTC(2026, 5, 1);
  const sA = await QB.SRSStore.grade(bA.id, qA, QB.SRS.RATINGS.good, T);
  const sB = await QB.SRSStore.grade(bB.id, qB, QB.SRS.RATINGS.good, T);
  eq(sA.stability, 4.8, 'bA 评分用 preset 稳定度 4.8');
  eq(sB.stability, 2.3065, 'bB 无 preset 用官方默认 2.3065（py-fsrs 6.3.2 w2）');
  ok(sA.stability > sB.stability, 'preset 更稳定 → 稳定度更大（' + sA.stability + ' > ' + sB.stability + '）');

  // 全局权重变化不影响已有 preset：bA 第二次 good 的稳定度 = wA 下纯函数重放结果
  await O.saveWeights(QB.FSRS.DEFAULT_W.map((v, i) => (i === 2 ? 8 : v)), { samples: 400 });
  const sA2 = await QB.SRSStore.grade(bA.id, qA, QB.SRS.RATINGS.good, sA.due);
  const refA2 = QB.FSRS.review(
    QB.FSRS.review(null, QB.FSRS.RATINGS.good, T, wA), QB.FSRS.RATINGS.good,
    QB.FSRS.review(null, QB.FSRS.RATINGS.good, T, wA).due, wA);
  approx(sA2.stability, refA2.stability, 1e-6, 'bA 第二次评分仍严格按 preset 权重（全局 8.0 不影响）');
  // bB：第一次评分时全局仍是默认权重（sB 已产生），第二次评分时全局已换 8.0
  const sB2 = await QB.SRSStore.grade(bB.id, qB, QB.SRS.RATINGS.good, sB.due);
  const wGlobalNow = await O.getActiveWeights(bB.id); // 8.0 组
  const refBFirst = QB.FSRS.review(null, QB.FSRS.RATINGS.good, T, QB.FSRS.DEFAULT_W);
  const refB2 = QB.FSRS.review(refBFirst, QB.FSRS.RATINGS.good, refBFirst.due, wGlobalNow);
  approx(sB2.stability, refB2.stability, 1e-6, 'bB 第二次按新全局权重（首次默认）');
  eq(wGlobalNow[2], 8, '当前 bB 活动权重 w2=8');
  ok(Math.abs(sA2.stability - sB2.stability) > 1e-6, '两库权重链结果可区分');
  clearOpt();
  await QB.SRSStore.clear(bA.id);
  await QB.SRSStore.clear(bB.id);
}

/* ================= F3：纯计算核心 / Worker 选择器 / 回退 ================= */
// 40 道题各 2 次评分 = 40 个相邻样本（<100 门控），含 again 与多档位，供多个 section 复用
const shortLog = [];
for (let i = 0; i < 40; i++) {
  const r = i % 3 === 0 ? 1 : 3;
  shortLog.push({ t: i * DAY, h: 'c' + i, r: 3 }, { t: (i + 1) * DAY, h: 'c' + i, r: r });
}

section('F3 核心拆分：Core 与存储层同源');
{
  eq(QB.FSRSTrainCore.MIN_SAMPLES, O.MIN_SAMPLES, 'FSRSOpt.MIN_SAMPLES 透传 Core 常量');
  eq(QB.FSRSTrainCore.TRAIN_SUBSAMPLE, O.TRAIN_SUBSAMPLE, 'TRAIN_SUBSAMPLE 同源');
  eq(QB.FSRSTrainCore.ITERATIONS, O.ITERATIONS, 'ITERATIONS 同源');
  // 门控失败路径：computeTrain（不写盘）与 train（存储包装）返回一致
  const c1 = QB.FSRSTrainCore.computeTrain(shortLog);
  const c2 = await O.train(shortLog);
  ok(!c1.ok && !c2.ok, '门控失败：Core 与 train 均拒绝');
  eq(c1.samples, c2.samples, '门控失败：样本数一致');
  eq(c1.reason, c2.reason, '门控失败：原因一致');
}

section('F3 computeTrain 门控失败绝不写盘');
{
  clearOpt();
  const before = QB.Storage.get(QB.KEYS.metaFsrsWeights, null);
  QB.FSRSTrainCore.computeTrain([]); // 空日志
  QB.FSRSTrainCore.computeTrain(shortLog);
  eq(QB.Storage.get(QB.KEYS.metaFsrsWeights, null), before, 'Core 两次拒绝后权重存储不变（仍为 null）');
  ok(!(await O.getWeightsMeta()), '无个性化 meta');
}

section('F3 Worker 支持判定（纯函数）');
{
  const S = QB.FSRSTrain.supported;
  ok(!S({ protocol: 'file:', hasWorker: true }), 'file:// 即便有 Worker 也不走');
  ok(!S({ protocol: 'http:', hasWorker: false }), 'http 但无 Worker 构造器 → false');
  ok(S({ protocol: 'http:', hasWorker: true }), 'http + Worker → true');
  ok(S({ protocol: 'https:', hasWorker: true }), 'https + Worker → true');
  ok(!S({ protocol: null, hasWorker: true }), '协议未知 → false');
  ok(!S(), 'Node 测试环境默认判定 false（回退主线程）');
}

section('F3 run：不支持环境走主线程 compute');
{
  let computeCalls = 0;
  const r = await QB.FSRSTrain.run(shortLog, {
    env: { protocol: 'file:', hasWorker: true },
    compute: (log) => { computeCalls++; return QB.FSRSTrainCore.computeTrain(log); }
  });
  eq(computeCalls, 1, 'file://：compute 回退被调用 1 次');
  ok(!r.ok && /样本不足/.test(r.reason), 'file://：回退结果正确');
}

/** 假 Worker：捕获 postMessage，按 handler 生成回包（模拟 Worker 消息往返） */
function makeFakeWorker(deps) {
  const sent = { messages: [], terminated: 0 };
  const worker = {
    onmessage: null, onerror: null,
    postMessage(m) {
      sent.messages.push(m);
      Promise.resolve().then(() => {
        try {
          const out = deps.respond(m);
          if (out && worker.onmessage) worker.onmessage({ data: out });
        } catch (e) {
          if (worker.onerror) worker.onerror({ message: e.message });
        }
      });
    },
    terminate() { sent.terminated++; }
  };
  return { worker: worker, sent: sent };
}

section('F3 run：Worker 成功路径（消息协议 + 不走 compute）');
{
  const fake = makeFakeWorker({
    respond: (m) => {
      eq(m.type, 'train', 'Worker 收到 type=train');
      eq(m.initWeights, QB.FSRS.DEFAULT_W, 'Worker 收到官方初始权重');
      eq(m.iterations, QB.FSRSTrainCore.ITERATIONS, 'Worker 收到 iterations');
      eq(m.subsample, QB.FSRSTrainCore.TRAIN_SUBSAMPLE, 'Worker 收到 subsample');
      eq(m.revlog, shortLog, 'revlog 原样传入 Worker');
      // 模拟 worker 端真实计算后回包
      return { type: 'done', result: QB.FSRSTrainCore.computeTrain(m.revlog, {
        initWeights: m.initWeights, iterations: m.iterations, subsample: m.subsample
      }) };
    }
  });
  let computeCalls = 0;
  const r = await QB.FSRSTrain.run(shortLog, {
    env: { protocol: 'https:', hasWorker: true },
    createWorker: () => fake.worker,
    compute: () => { computeCalls++; return { ok: true, via: 'main' }; }
  });
  eq(computeCalls, 0, 'Worker 成功：主线程 compute 未被调用');
  ok(!r.ok && /样本不足/.test(r.reason), 'Worker 回包结果被透传');
  eq(fake.sent.terminated, 1, '完成后 terminate Worker');
}

section('F3 run：Worker 构造失败/运行错误自动回退');
{
  let computeCalls = 0;
  const r1 = await QB.FSRSTrain.run(shortLog, {
    env: { protocol: 'https:', hasWorker: true },
    createWorker: () => { throw new Error('boom'); },
    compute: (log) => { computeCalls++; return QB.FSRSTrainCore.computeTrain(log); }
  });
  eq(computeCalls, 1, '构造抛错：回退 compute');
  ok(!r1.ok, '构造抛错：回退结果正确');

  const fakeErr = makeFakeWorker({ respond: () => { throw new Error('x'); } });
  // respond 抛错 → fake 的 onerror 路径
  let computeCalls2 = 0;
  const r2 = await QB.FSRSTrain.run(shortLog, {
    env: { protocol: 'https:', hasWorker: true },
    createWorker: () => fakeErr.worker,
    compute: (log) => { computeCalls2++; return QB.FSRSTrainCore.computeTrain(log); }
  });
  eq(computeCalls2, 1, 'Worker onerror：回退 compute');
  ok(!r2.ok, 'Worker onerror：回退结果正确');
}

section('F3 trainAsync：Worker 回包采纳后由主线程写盘到作用域');
{
  clearOpt();
  const fakeOk = makeFakeWorker({
    respond: (m) => ({ type: 'done', result: {
      ok: true, samples: 1260, trainedSamples: 1260, defaultLoss: 0.35, loss: 0.34,
      improvement: 0.028, weights: m.initWeights.map((v, i) => i === 0 ? v + 0.05 : v)
    } })
  });
  const r = await O.trainAsync('workerBank', {
    env: { protocol: 'https:', hasWorker: true },
    createWorker: () => fakeOk.worker
  });
  ok(r.ok, 'trainAsync：Worker 成功结果返回 ok');
  const meta = await O.getWeightsMeta('workerBank');
  ok(!!meta, 'trainAsync：权重写入 bank preset');
  eq(meta.trainedSamples, 1260, 'trainAsync：meta.trainedSamples 落盘');
  eq(meta.scope, 'bank', 'trainAsync：meta.scope=bank');
  ok(!(await O.getWeightsMeta()), 'trainAsync：全局作用域未被污染');
  clearOpt();
}

section('增量重训（P1）：训练点记录 + shouldRetrain 增量触发 + 热启动');
{
  clearOpt();
  const bank = 'warmBank';
  // 强信号夹具写入该库作用域（补 b=bank），用「作用域读」训练（贴近生产路径）
  await O.appendLog(STRONG_LOG.map((e) => ({ t: e.t, h: e.h, r: e.r, b: bank })));
  const scoped = await O.readLogForScope(bank);
  eq(scoped.length, STRONG_LOG.length, '作用域日志就绪（' + scoped.length + ' 条）');

  // 首次训练：无历史权重 → 起点为官方默认（非热启动）
  const r1 = await O.train(null, bank);
  ok(r1.ok, '首次训练被采纳：' + (r1.ok ? (r1.improvement * 100).toFixed(2) + '%' : r1.reason));
  eq(r1.warmStarted, false, '首次训练 warmStarted=false（起点=官方默认）');
  const meta1 = await O.getWeightsMeta(bank);
  eq(meta1.trainedLogLen, scoped.length, 'meta 记录训练点日志长度（增量判定基准）');
  eq(meta1.warmStarted, false, 'meta 记录 warmStarted=false');

  // 立即判定：无新增 → 不建议重训
  const s0 = await O.shouldRetrain(bank);
  eq(s0.newCount, 0, '刚训练完：新增 0');
  eq(s0.sinceLen, scoped.length, 'sinceLen=训练点日志长度');
  eq(s0.hasWeights, true, 'hasWeights=true');
  eq(s0.retrain, false, '无新增：不建议重训');
  eq(s0.minNew, O.RETRAIN_MIN_NEW, '阈值默认 = MIN_SAMPLES');

  // 追加 40 条（< 阈值 100）→ 仍不建议
  const extra = [];
  for (let i = 0; i < 40; i++) extra.push({ t: 1e13 + i * DAY, h: 'warm_a' + i, r: i % 2 ? 3 : 1, b: bank });
  await O.appendLog(extra);
  const s1 = await O.shouldRetrain(bank);
  eq(s1.newCount, 40, '新增 40 条');
  eq(s1.retrain, false, '新增 40 < 100：不建议重训');

  // 再追加 60 条（累计 100）→ 建议重训；阈值可调
  const extra2 = [];
  for (let i = 0; i < 60; i++) extra2.push({ t: 2e13 + i * DAY, h: 'warm_b' + i, r: i % 2 ? 3 : 1, b: bank });
  await O.appendLog(extra2);
  const s2 = await O.shouldRetrain(bank);
  eq(s2.newCount, 100, '新增累计 100 条');
  eq(s2.retrain, true, '新增 ≥ 阈值：建议重训');
  eq((await O.shouldRetrain(bank, { minNew: 1000 })).retrain, false, 'minNew 可调（1000 时不建议）');

  // 第二次训练走热启动：起点=上次采纳权重，但门控基线仍为官方默认（口径不放宽）
  const r2 = await O.train(null, bank);
  eq(r2.warmStarted, true, '第二次训练 warmStarted=true（起点=上次采纳权重）');
  eq(O.WARM_ITERATIONS < O.ITERATIONS, true, '热启动迭代数更少（' + O.WARM_ITERATIONS + ' < ' + O.ITERATIONS + '）');
  if (r2.ok) {
    eq(r2.gateBasis, 'holdout', '热启动后门控仍基于独立留出集');
    ok(r2.improvement >= 0.002, '热启动后仍达 0.2% 门控（' + (r2.improvement * 100).toFixed(2) + '%）');
    eq((await O.getWeightsMeta(bank)).trainedLogLen, (await O.readLogForScope(bank)).length, '采纳后训练点前移到最新日志长度');
  } else {
    ok(/改善|样本不足/.test(r2.reason), '未采纳时如实给出原因（' + r2.reason + '）');
  }

  // Worker 路径同样透传热启动参数（基线仍 21 维官方默认）
  let seenMsg = null;
  const fakeWarm = makeFakeWorker({
    respond: (m) => { seenMsg = m; return { type: 'done', result: { ok: false, reason: 'spy', samples: 0 } }; }
  });
  await O.trainAsync(bank, { env: { protocol: 'https:', hasWorker: true }, createWorker: () => fakeWarm.worker });
  ok(seenMsg && Array.isArray(seenMsg.startWeights) && seenMsg.startWeights.length === 21, 'trainAsync 向 Worker 透传热启动起点（21 维）');
  eq(seenMsg.iterations, O.WARM_ITERATIONS, 'trainAsync 透传热启动迭代数');
  eq(seenMsg.initWeights.length, 21, '门控基线仍为官方默认（21 维）');
  clearOpt();
}

section('P2-07（L-11）warmStarted 按值判定：数值相同就不是热启动');
{
  clearOpt();
  const log = STRONG_LOG.map((e) => ({ t: e.t, h: e.h, r: e.r }));
  const baselineBefore = QB.FSRS.DEFAULT_W.slice();
  // 持久化读回来的权重是「新数组、相同数值」：此前用引用比较会误标成热启动
  const r1 = QB.FSRSTrainCore.computeTrain(log, { startWeights: QB.FSRS.DEFAULT_W.slice(), iterations: 5 });
  eq(r1.warmStarted, false, '起点数值等于官方默认（另一个数组）→ warmStarted=false');
  const perturbed = QB.FSRS.DEFAULT_W.slice();
  perturbed[0] = perturbed[0] + 0.1;
  const r2 = QB.FSRSTrainCore.computeTrain(log, { startWeights: perturbed, iterations: 5 });
  eq(r2.warmStarted, true, '起点数值不同 → warmStarted=true');
  const r3 = QB.FSRSTrainCore.computeTrain(log, { startWeights: QB.FSRS.DEFAULT_W });
  eq(r3.warmStarted, false, '起点就是基线数组本身 → warmStarted=false');
  eq(QB.FSRSTrainCore.sameWeights([1, 2], [1, 2]), true, 'sameWeights：等值数组判同');
  eq(QB.FSRSTrainCore.sameWeights([1, 2], [1, 2, 3]), false, 'sameWeights：长度不同判异');
  eq(QB.FSRSTrainCore.sameWeights(null, [1]), false, 'sameWeights：非数组判异');
  eq(JSON.stringify(QB.FSRS.DEFAULT_W), JSON.stringify(baselineBefore), '门控基线未被训练改动');
}

section('#9 权重保存串行化（并发 scope 不互相覆盖）');
{
  const origRead = QB.DB.weights.read;
  const origWrite = QB.DB.weights.write;
  let store = { global: null, banks: {} };
  // 模拟「两个 scope 同时读到同一旧快照」：读延迟一拍，写也延迟一拍
  QB.DB.weights.read = async () => {
    const snap = JSON.parse(JSON.stringify(store));
    await new Promise((r) => setTimeout(r, 5));
    return snap;
  };
  QB.DB.weights.write = async (s) => {
    store = JSON.parse(JSON.stringify(s));
    await new Promise((r) => setTimeout(r, 5));
  };
  const w = QB.FSRS.DEFAULT_W.map((x) => x + 0.01);
  try {
    await Promise.all([
      O.saveWeights(w, { tag: 'G' }),
      O.saveWeights(w, { tag: 'A' }, 'bankA'),
      O.saveWeights(w, { tag: 'B' }, 'bankB')
    ]);
  } finally {
    QB.DB.weights.read = origRead;
    QB.DB.weights.write = origWrite;
  }
  ok(!!store.global, '并发保存后全局权重仍在');
  ok(!!store.banks.bankA, '并发保存后 bankA preset 仍在（修复前被后写覆盖）');
  ok(!!store.banks.bankB, '并发保存后 bankB preset 仍在');
}

section('#9b 跨标签权重写互斥（Web Locks）：读改写整体在锁内');
{
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const events = [];
  let busy = false;
  const queue = [];
  const pump = () => {
    if (busy || !queue.length) return;
    const run = queue.shift();
    busy = true;
    run();
  };
  // 真实 Web Locks 语义的替身：同名锁互斥、后到排队；记录持锁区间
  const locks = {
    request(name, task) {
      return new Promise((resolve, reject) => {
        queue.push(async () => {
          events.push('acquire:' + name);
          try {
            const r = await task();
            events.push('release:' + name);
            resolve(r);
          } catch (e) {
            events.push('release:' + name);
            reject(e);
          } finally {
            busy = false;
            pump();
          }
        });
        pump();
      });
    }
  };
  Object.defineProperty(globalThis, 'navigator', { value: { locks: locks }, configurable: true });

  const origRead = QB.DB.weights.read;
  const origWrite = QB.DB.weights.write;
  const origRemove = QB.DB.weights.remove;
  QB.DB.weights.read = async () => {
    events.push(busy ? 'read:locked' : 'read:unlocked');
    return { global: null, banks: {} };
  };
  QB.DB.weights.write = async () => { events.push(busy ? 'write:locked' : 'write:unlocked'); };
  QB.DB.weights.remove = async () => { events.push(busy ? 'remove:locked' : 'remove:unlocked'); };

  const w = QB.FSRS.DEFAULT_W.map((x) => x + 0.02);
  try {
    await O.saveWeights(w, { tag: 'G' });
    await O.saveWeights(w, { tag: 'A' }, 'bankA');
    await O.resetWeights('bankA');
  } finally {
    // Node 20 没有 globalThis.navigator（Node 21+ 才提供），此时 navDesc 是 undefined，
    // 直接交给 defineProperty 会抛 TypeError 并把整个套件打断；没有原描述符就删掉本用例注入的值。
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc);
    else delete globalThis.navigator;
    QB.DB.weights.read = origRead;
    QB.DB.weights.write = origWrite;
    QB.DB.weights.remove = origRemove;
  }
  const acquires = events.filter((e) => e === 'acquire:qforge:fsrs-weights').length;
  eq(acquires, 3, '保存两次 + 删除一次各取同一把锁一次（实测 ' + acquires + '）');
  eq(events.filter((e) => e.indexOf(':unlocked') >= 0).length, 0,
    '读/写/删全部发生在锁内（实测事件：' + events.join(' → ') + '）');
  ok(events.indexOf('read:locked') < events.indexOf('release:qforge:fsrs-weights'),
    '读改写整体在同一个锁区间内');
}

section('Q-M08 revlog 满载/重建后按时间口径判定增量');
{
  clearOpt();
  const bank = 'satBank';
  const LIMIT = O.LOG_LIMIT;
  const baseT = Date.now() - 365 * DAY;
  const bulk = [];
  for (let i = 0; i < LIMIT; i++) {
    bulk.push({ t: baseT + i * 1000, h: 'sat' + (i % 500), r: (i % 4) + 1, b: bank });
  }
  await O.appendLog(bulk);
  eq((await O.readLogForScope(bank)).length, LIMIT, '日志已满载到上限 ' + LIMIT);

  // 训练点 = 满载长度，训练时间 = 最后一条历史日志的时间
  const trainedAt = baseT + (LIMIT - 1) * 1000;
  await O.saveWeights(QB.FSRS.DEFAULT_W.slice(), { trainedLogLen: LIMIT, trainedAt: trainedAt }, bank);
  const s0 = await O.shouldRetrain(bank);
  eq(s0.logLen, LIMIT, '满载：logLen 恒等于上限');
  eq(s0.basis, 'time', '满载改用时间口径（长度差失去意义）');
  eq(s0.newCount, 0, '训练点之后无新增：newCount=0');
  eq(s0.retrain, false, '满载且无新增：不建议重训');

  // 追加 120 条晚于训练点的日志：FIFO 挤掉等量旧记录，长度不变
  const add = [];
  for (let i = 0; i < 120; i++) add.push({ t: trainedAt + (i + 1) * 1000, h: 'new' + i, r: 3, b: bank });
  await O.appendLog(add);
  const s1 = await O.shouldRetrain(bank);
  eq(s1.logLen, LIMIT, '追加后长度仍是上限（旧实现恒判 0 的根源）');
  eq(s1.basis, 'time', '仍走时间口径');
  eq(s1.newCount, 120, '时间口径看到 120 条新增');
  eq(s1.retrain, true, '新增 ≥ 阈值：满载后仍会建议重训');
  eq((await O.shouldRetrain(bank, { minNew: 121 })).retrain, false, 'minNew 覆盖时间口径');

  // 日志被清空重建（logLen < trainedLogLen）：同样按时间口径
  clearOpt();
  const bank2 = 'rebuildBank';
  const few = [];
  for (let i = 0; i < 5; i++) few.push({ t: baseT + (i + 1) * 1000, h: 'rb' + i, r: 3, b: bank2 });
  await O.appendLog(few);
  await O.saveWeights(QB.FSRS.DEFAULT_W.slice(), { trainedLogLen: 500, trainedAt: baseT }, bank2);
  const s2 = await O.shouldRetrain(bank2);
  eq(s2.basis, 'time', 'logLen < fromLen：改走时间口径');
  eq(s2.newCount, 5, '重建后 5 条都晚于训练点');

  // 未满载且长度正常增长：口径与旧实现一致
  const s3 = await O.shouldRetrain(bank2, { minNew: 0 });
  eq(s3.basis, 'time', '（上例仍满足 logLen<fromLen）');
  clearOpt();
  const bank3 = 'lenBank';
  const l1 = [];
  for (let i = 0; i < 10; i++) l1.push({ t: baseT + i * 1000, h: 'l' + i, r: 3, b: bank3 });
  await O.appendLog(l1);
  await O.saveWeights(QB.FSRS.DEFAULT_W.slice(), { trainedLogLen: 10 }, bank3);
  const l2 = [];
  for (let i = 0; i < 7; i++) l2.push({ t: baseT + (20 + i) * 1000, h: 'l2' + i, r: 3, b: bank3 });
  await O.appendLog(l2);
  const s4 = await O.shouldRetrain(bank3);
  eq(s4.basis, 'length', '未满载：维持长度差口径');
  eq(s4.newCount, 7, '长度差 17-10=7');
}

console.log('\n================ 汇总 ================');
console.log('通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  failures.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('FSRS 优化器单元测试全部通过 ✅');
}
