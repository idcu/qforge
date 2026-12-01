/**
 * 答题会话与考试计时器边界（P2-07）
 *
 * 覆盖两条「静默失效」：
 *   L-09 不定项（indefinite）题按数字键此前无任何反应：selectByIndex 只列了 single/multi，
 *        indefinite 落进 else 分支直接 return → 用户以为键盘坏了。现按多选语义切换。
 *   L-14 后台标签页的 setInterval 被浏览器压到约 1 分钟一次，倒计时到期只能等下一次 tick，
 *        自动交卷最多迟到一分钟。现页面恢复可见时 catchUp 立即补算并交卷，文案说明「后台期间到期」。
 *
 * 判据：每条断言都对应可观察行为（答案数组、toast 文案、State.view），不做源码字符串断言。
 * 运行：node scripts/quiz-session.test.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './_harness.mjs';
import { createAssert } from './lib/assert.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const { QB } = await createHarness(ROOT);
QB.DB.init();

let pass = 0;
const failures = [];
const A = createAssert({ failures: failures, onPass: () => { pass++; } });
const ok = A.ok;
const eq = A.eq;
const section = A.section;

const rejections = [];
process.on('unhandledRejection', (e) => { rejections.push(e); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms) {
  const limit = ms || 2000;
  const start = Date.now();
  while (Date.now() - start < limit) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}

/* ---------------- 会话上下文（app.js 在生产环境注入的同一组依赖） ---------------- */
const State = { view: 'quiz', engine: null, bankId: '', bank: null, quizMeta: {}, timer: null, timerText: '' };
const toasts = [];
let renders = 0;
QB.QuizSession.attach({
  State: State,
  UI: { toast: (msg, kind) => { toasts.push({ msg: msg, kind: kind }); } },
  render: () => { renders++; },
  updateStatus: () => {},
  notifyBackgroundError: (label, e) => { toasts.push({ msg: 'bg:' + label, kind: 'bg', err: e }); },
  invalidateReviewLog: () => {},
  reviewLogFor: async () => [],
  ensureBankQuestions: async () => []
});

function options() {
  return [
    { letter: 'A', text: '甲' },
    { letter: 'B', text: '乙' },
    { letter: 'C', text: '丙' },
    { letter: 'D', text: '丁' }
  ];
}
function makeQ(type, answer) {
  return { type: type, question: type + ' 题', options: options(), answer: answer };
}
function setEngine(q, mode) {
  const e = new QB.QuizEngine();
  e.loadQuestions([q], 'mixed', { shuffleOptions: false });
  e.mode = mode || 'practice';
  State.engine = e;
  return e;
}
const evt = (key) => ({ key: key, preventDefault() {} });
function press(key) {
  QB.QuizSession.handleQuizKey(evt(key));
}

const bank = await QB.DB.banks.create({ name: 'P2-07 键盘' });
State.bankId = bank.id;
State.bank = bank;

section('L-09 数字键：单选 / 多选 / 不定项 / 判断 都有明确行为');
{
  const single = setEngine(makeQ('single', 'B'));
  press('2');
  eq(single.getUserAnswer(), 'B', '单选：按 2 选中 B');

  const multi = setEngine(makeQ('multi', 'AC'));
  press('1');
  eq(JSON.stringify(multi.getUserAnswer()), '["A"]', '多选：按 1 选中 A');
  press('3');
  eq(JSON.stringify(multi.getUserAnswer()), '["A","C"]', '多选：再按 3 叠加 C（不覆盖）');

  const indef = setEngine(makeQ('indefinite', 'AB'));
  press('1');
  eq(JSON.stringify(indef.getUserAnswer()), '["A"]', '不定项：按 1 选中 A（此前静默无效）');
  press('2');
  eq(JSON.stringify(indef.getUserAnswer()), '["A","B"]', '不定项：再按 2 叠加 B');
  press('1');
  eq(JSON.stringify(indef.getUserAnswer()), '["B"]', '不定项：再按 1 取消 A（切换语义）');

  const judge = setEngine(makeQ('judge', true));
  press('1');
  eq(judge.getUserAnswer(), true, '判断：按 1 选「正确」');
  press('2');
  eq(judge.getUserAnswer(), false, '判断：单值题，再按 2 覆盖为「错误」（后按生效）');
  const judge2 = setEngine(makeQ('judge', false));
  press('2');
  eq(judge2.getUserAnswer(), false, '判断：按 2 选「错误」');

  const single2 = setEngine(makeQ('single', 'A'));
  press('8');
  eq(single2.getUserAnswer(), undefined, '越界数字（8，但只有 4 个选项）不改答案');
  press('0');
  eq(single2.getUserAnswer(), undefined, '0 不触发作答（不在 1-8 范围）');

  const material = setEngine({
    type: 'material', question: '材料题',
    children: [makeQ('single', 'A'), makeQ('multi', 'AB')]
  });
  press('1');
  eq(material.getUserAnswer(), undefined, '材料题：数字键明确禁用（多小问共用，需鼠标点选）');
  eq(renders > 0, true, '作答后触发渲染（数字键没有被静默吞掉）');
}

section('L-14 考试计时器：后台节流由 catchUp 补发，正常到期仍标 tick');
{
  let info = null;
  const t = QB.createExamTimer({ durationMs: 40, onExpire: (i) => { info = i; } });
  t.start();
  eq(t.catchUp(), false, '未到期：catchUp 返回 false 且不停止');
  eq(t.isRunning(), true, '未到期：计时继续运行');
  // 真正等过 40ms，但 1s 的 setInterval 还没 tick —— 模拟后台标签页被节流
  await sleep(120);
  eq(info, null, '模拟后台：setInterval 未触发前不会凭空到期');
  eq(t.catchUp(), true, 'catchUp 立即补发到期（返回 true）');
  eq(info && info.reason, 'catch-up', '补发的 onExpire 标注 reason=catch-up');
  eq(t.getRemaining(), 0, '补发后剩余时间归零');
  eq(t.isRunning(), false, '补发后停表');
  eq(t.catchUp(), false, '已到期停表后再次 catchUp 不重复触发');

  let info2 = null;
  const t2 = QB.createExamTimer({ durationMs: 60, onExpire: (i) => { info2 = i; } });
  t2.start();
  await sleep(1100);
  eq(info2 && info2.reason, 'tick', '正常前台到期仍走 tick（reason=tick）');
}

section('L-14 答题会话接线：后台到期自动交卷并给出可见文案');
{
  toasts.length = 0;
  const q = makeQ('single', 'A');
  QB.QuizSession.beginQuiz([q], 'exam', '后台节流用例', { durationMs: 40 });
  eq(State.view, 'quiz', '开考后进入答题视图');
  eq(!!State.timer, true, '考试计时器已创建');
  eq(QB.QuizSession.catchUpTimer(), false, '刚开考时 catchUpTimer 返回 false（未到期）');
  await sleep(120);
  eq(QB.QuizSession.catchUpTimer(), true, '后台恢复：catchUpTimer 立即检测到到期');
  const expiredToast = toasts.filter((x) => /考试时间到/.test(x.msg));
  eq(expiredToast.length, 1, '自动交卷有一次 toast 提示');
  ok(expiredToast.length === 1 && /后台/.test(expiredToast[0].msg),
    '文案说明是「页面在后台期间已到期」（实测：' + (expiredToast[0] ? expiredToast[0].msg : '无') + '）');
  const settled = await waitUntil(() => State.view === 'result', 3000);
  eq(settled, true, '自动交卷走到结果页（view=result）');
  eq(rejections.length, 0, '自动交卷过程无非受控 Promise 拒绝');
}

section('Q-M20 选项组内方向键只移动焦点、不翻题');
{
  const q1 = makeQ('single', 'A');
  const q2 = makeQ('single', 'A');
  const e = new QB.QuizEngine();
  e.loadQuestions([q1, q2], 'mixed', { shuffleOptions: false });
  e.mode = 'practice';
  State.engine = e;

  const focused = [];
  const prevented = [];
  const group = { querySelectorAll() { return [optA, optB]; } };
  const optA = {
    focus() { focused.push('A'); },
    getAttribute(k) { return k === 'role' ? 'radio' : (k === 'data-option' ? '1' : null); },
    closest(sel) { return sel === '[role="radiogroup"]' ? group : null; }
  };
  const optB = { focus() { focused.push('B'); } };

  QB.QuizSession.handleQuizKey({ key: 'ArrowRight', target: optA, preventDefault() { prevented.push(1); } });
  eq(focused.join(','), 'B', 'ArrowRight：焦点移到组内下一个选项');
  eq(prevented.length, 1, '方向键在选项组内被消费（preventDefault）');
  eq(e.currentIndex, 0, '不翻题（当前仍第 1 题）');

  QB.QuizSession.handleQuizKey({ key: 'ArrowUp', target: optA, preventDefault() {} });
  eq(focused.join(','), 'B,B', 'ArrowUp：从首个选项向前循环到组内最后一个');

  // 组内焦点、非方向键：不改变翻题行为
  QB.QuizSession.handleQuizKey({ key: 'ArrowRight', target: null, preventDefault() {} });
  eq(e.currentIndex, 1, '组外焦点：ArrowRight 仍翻到下一题');
}

console.log('\n通过: ' + pass + '，失败: ' + failures.length);
if (failures.length) {
  console.log('失败项：');
  failures.forEach((f) => console.log('  - ' + f));
}
process.exitCode = failures.length ? 1 : 0;

