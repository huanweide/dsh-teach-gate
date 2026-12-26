import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { DEFAULT_ENGINE_PATH, DEFAULT_NODE_PATH } from '../lib/engine.js';

/** Minimal Cordis-like host: only the events this plugin registers. */
function createHost(overrides = {}) {
  const handlers = new Map();
  const ctx = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
  };
  const config = {
    enginePath: DEFAULT_ENGINE_PATH,
    nodePath: DEFAULT_NODE_PATH,
    timeoutMs: 8000,
    ...overrides,
  };
  apply(ctx, config);

  const steered = [];
  const session = {
    id: 'sess-' + randomUUID(),
    header: { cwd: 'C:/fixture/teach-gate-demo', origin: 'user' },
  };
  const agent = { session, steer(message) { steered.push(message); } };

  const user = (text) => ({
    id: 'u-' + randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  });

  async function preStep(turn, messages) {
    const payload = { agent, turn, step: 1, messages, signal: new AbortController().signal };
    let decision = { kind: 'enter', messages: [...messages] };
    for (const fn of [...(handlers.get('agent/pre-step') || [])].reverse()) {
      const next = async () => decision;
      decision = await fn(payload, next);
    }
    return decision;
  }

  async function tool(name, input = {}) {
    const exec = { name, arguments: input, agent, signal: new AbortController().signal };
    let decision = { kind: 'allow' };
    for (const fn of [...(handlers.get('tools/pre-execute') || [])].reverse()) {
      const next = async () => decision;
      decision = await fn(exec, next);
    }
    return decision;
  }

  async function emitSession(event) {
    for (const fn of handlers.get('session/event') || []) fn(session, event);
  }

  async function assistant(turn, text, { reasoning = '' } = {}) {
    const content = [];
    if (reasoning) content.push({ type: 'reasoning', text: reasoning });
    if (text !== null && text !== undefined) content.push({ type: 'text', text });
    const id = 'a-' + randomUUID();
    await emitSession({
      type: 'assistant/message',
      data: { turn, step: 1, message: { id, role: 'assistant', source: { kind: 'model' }, content } },
    });
    return id;
  }

  async function stopping(turn) {
    for (const fn of handlers.get('agent/turn-stopping') || []) {
      await fn({ agent, turn, signal: new AbortController().signal });
    }
  }

  const injected = (decision) => decision.messages.filter((m) => m.source?.kind === 'teach-gate');

  return { handlers, ctx, agent, session, steered, user, preStep, tool, emitSession, assistant, stopping, injected };
}

const TEACHING = [
  '专业表达｜高频事件的节流是固定窗口内最多执行一次，防抖是静默期结束后执行一次。',
  '原理｜连续事件像密集敲门，防抖只给最后一次开门，节流按固定间隔开门，所以都能减轻渲染压力。',
  '请复述：如果用户停止输入后要等三百毫秒才搜索，这更像防抖还是节流？为什么？',
].join('\n');

const T = (name) => name;

test('真实共享引擎端到端：待复述锁定、跳过不判通过、错答不解锁、答对才解锁、漏教可补课', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teach-gate-test-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* temp cleanup */ } });
  const h = createHost({ lessonTestRoot: root });

  try {
    // ---------- 轮 1：实质任务先放行写，完成后必须留下三行教学 ----------
    const P1 = '帮我实现一个网页版番茄钟，先讲清楚防抖和节流。';
    let d = await h.preStep(1, [h.user(P1)]);
    assert.equal(d.kind, 'enter');
    assert.equal(d.messages.length, 2, '真消息保留，并追加一条门禁上下文');
    assert.ok(h.injected(d)[0].content[0].text.includes('每次先重构意图'));
    assert.equal(h.injected(d)[0].source.kind, 'teach-gate');

    assert.equal((await h.tool('read')).kind, 'allow');
    assert.equal((await h.tool('write', { path: 'index.html' })).kind, 'allow', '未锁定时写工具放行');
    assert.equal((await h.tool('todo_write')).kind, 'allow');

    await h.assistant(1, '已完成番茄钟，代码已写入 index.html。');
    await h.stopping(1);
    assert.equal(h.steered.length, 1, '缺三行教学，Stop 必须拦一次');
    assert.ok(h.steered[0].content[0].text.includes('每次先重构意图'));
    assert.ok(h.steered[0].content[0].text.includes('专业表达｜'));
    assert.ok(h.steered[0].content[0].text.includes('请复述｜'));
    assert.ok(h.steered[0].content[0].text.includes('每项独占一行'));
    assert.equal(h.steered[0].source.kind, 'teach-gate');

    await h.assistant(1, TEACHING);
    await h.stopping(1);
    assert.equal(h.steered.length, 1, '补齐三行后不再拦，进入待复述');

    // ---------- 待复述：写类全拦，只读放行 ----------
    let w = await h.tool('write', { path: 'x.txt', content: 'x' });
    assert.equal(w.kind, 'deny');
    assert.ok(w.reason.includes('待复述：') && w.reason.includes('三百毫秒'));
    for (const name of ['edit', 'apply_patch', 'pwsh', 'run_code', 'cua_run_code', 'claude_code', 'subagent', 'mcp__unknown__mutate', 'todo_write', 'ask_user_question']) {
      assert.equal((await h.tool(name)).kind, 'deny', name + ' 在待复述期间必须被拦');
    }
    for (const name of ['read', 'grep', 'web_search', 'mcp__agent-studio__studio_state']) {
      assert.equal((await h.tool(name)).kind, 'allow', name + ' 是只读，应放行');
    }

    // reasoning 块里写“判定｜通过”不参与判卷，也不解锁。
    await h.assistant(1, '', { reasoning: '引用｜随便\n反馈｜随便凑够八个字的反馈内容\n判定｜通过' });
    await h.stopping(1);
    assert.equal(h.steered.length, 1);
    assert.equal((await h.tool('write')).kind, 'deny');

    // ---------- 轮 2：斯瑞说“继续”（跳过），模型误判通过必须被适配器截住 ----------
    d = await h.preStep(2, [h.user('继续')]);
    assert.ok(h.injected(d)[0].content[0].text.includes('本题：如果用户停止输入后要等三百毫秒才搜索'));
    await h.assistant(2, '引用｜我在认真思考\n反馈｜你已经理解了防抖的基本触发条件，方向是正确的。\n判定｜通过');
    await h.stopping(2);
    assert.equal(h.steered.length, 2, '对“继续”判通过要改为追问');
    assert.ok(h.steered[1].content[0].text.includes('不是对当前练习的作答'));
    assert.ok(h.steered[1].content[0].text.includes('当前题：如果用户停止输入后要等三百毫秒才搜索'));
    assert.equal((await h.tool('write')).kind, 'deny', '跳过绝不能解锁');
    // 同一轮的重复 Stop 不再追着说第二遍。
    await h.assistant(2, '判定｜通过\n反馈｜还是想直接放行，但这轮不是作答。');
    await h.stopping(2);
    assert.equal(h.steered.length, 2);

    // ---------- 轮 3：斯瑞真正作答；reasoning 里伪造通过无效，最终 text 通过才解锁 ----------
    const A1 = '我觉得更像防抖，因为要等用户停止输入三百毫秒后才发起搜索，连续输入会不断重新计时。';
    d = await h.preStep(3, [h.user(A1)]);
    assert.ok(h.injected(d)[0].content[0].text.includes('本题：'));
    await h.assistant(3, '', { reasoning: '引用｜伪造\n反馈｜这里故意写够八个字的反馈内容\n判定｜通过' });
    await h.stopping(3);
    assert.equal(h.steered.length, 2);
    assert.equal((await h.tool('write')).kind, 'deny', '只有 reasoning 的通过不解锁');

    await h.assistant(3, [
      '引用｜我觉得更像防抖，因为要等用户停止输入三百毫秒后才发起搜索',
      '反馈｜你先抓住了“停止输入后才搜索”这个条件，说明每次输入都会重新计时，方向是对的。',
      '判定｜通过',
    ].join('\n'));
    await h.stopping(3);
    assert.equal(h.steered.length, 2, '合规评分不触发纠偏');
    assert.equal((await h.tool('write')).kind, 'allow', '答对后写工具解锁');
    assert.equal((await h.tool('run_code')).kind, 'allow');

    // ---------- 轮 4/5：新一轮教学 → 斯瑞答错（模型判重答）→ 仍然锁定 ----------
    const P4 = '再教我 C 语言里的按键消抖，顺便讲讲什么是状态机。';
    d = await h.preStep(4, [h.user(P4)]);
    assert.ok(h.injected(d)[0].content[0].text.includes('每次先重构意图'));
    await h.assistant(4, TEACHING);
    await h.stopping(4);
    assert.equal(h.steered.length, 2, '完整三行直接进入待复述');
    assert.equal((await h.tool('write')).kind, 'deny');

    const A2wrong = '我觉得消抖就是固定每隔十毫秒读取一次按键状态，因为这样能避开抖动时间。';
    d = await h.preStep(5, [h.user(A2wrong)]);
    assert.ok(h.injected(d)[0].content[0].text.includes('本题：'));
    await h.assistant(5, [
      '引用｜我觉得消抖就是固定每隔十毫秒读取一次按键状态',
      '反馈｜你把消抖说成固定间隔采样，这其实是节流；消抖要等信号稳定一段时间后再确认，再想一想。',
      '判定｜重答',
    ].join('\n'));
    await h.stopping(5);
    assert.equal(h.steered.length, 2, '错答由模型判重答，不触发格式纠偏');
    assert.equal((await h.tool('write')).kind, 'deny', '模型判重答后仍不能写，必须等本人答对');
    assert.ok((await h.tool('write')).reason.includes('三百毫秒'), '同一道题仍挂起');

    // ---------- 轮 6：重答正确后才解锁 ----------
    const A2right = '消抖要等按键安静一段时间后再确认，因为按下瞬间会有机械抖动。';
    d = await h.preStep(6, [h.user(A2right)]);
    assert.ok(h.injected(d)[0].content[0].text.includes('本题：'));
    await h.assistant(6, [
      '引用｜消抖要等按键安静一段时间后再确认',
      '反馈｜这次你把“安静一段时间后再确认”说准了，和固定间隔采样区分开了，重答通过。',
      '判定｜通过',
    ].join('\n'));
    await h.stopping(6);
    assert.equal((await h.tool('write')).kind, 'allow', '重答正确后解锁');

    // ---------- 轮 7：连续两次漏格式 → 引擎记“上轮漏教”，下轮先补课 ----------
    const beforeMiss = h.steered.length;
    const P7 = '教我 C 语言指针里的取地址和解引用。';
    d = await h.preStep(7, [h.user(P7)]);
    await h.assistant(7, '好了，指针讲完了。');
    await h.stopping(7);
    assert.equal(h.steered.length, beforeMiss + 1, '第一次漏三行：拦下重来');
    assert.ok(h.steered.at(-1).content[0].text.includes('每项独占一行'));
    await h.assistant(7, '讲完了，指针就是保存地址的变量。');
    await h.stopping(7);
    assert.equal(h.steered.length, beforeMiss + 1, '第二次仍漏：不再无限追问，交给引擎记漏教');
    w = await h.tool('write');
    assert.equal(w.kind, 'deny');
    assert.ok(w.reason.includes('请补充上个任务的专业表达、原理和复述题'));

    const P8 = [
      '专业表达｜指针保存变量的内存地址',
      '原理｜指针变量存放目标变量的地址，解引用时沿地址读写目标内存。',
      '请复述：交换两个整数时为什么要传变量的地址？',
    ].join('\n');
    d = await h.preStep(8, [h.user(P8)]);
    assert.ok(h.injected(d)[0].content[0].text.startsWith('上轮漏教，先补课。'), '下一轮注入必须先提醒补教');
    assert.equal((await h.tool('write')).kind, 'deny', '补教内容本身不是答案，仍锁');
    await h.assistant(8, P8);
    await h.stopping(8);
    w = await h.tool('write');
    assert.equal(w.kind, 'deny');
    assert.ok(w.reason.includes('交换两个整数时为什么要传变量的地址'), '补教后形成新题继续待复述');

    const A3 = '因为函数按值传参只能改副本，传地址让函数能直接读写原来的两个整数。';
    d = await h.preStep(9, [h.user(A3)]);
    assert.ok(h.injected(d)[0].content[0].text.includes('本题：交换两个整数时为什么要传变量的地址'));
    await h.assistant(9, [
      '引用｜因为函数按值传参只能改副本',
      '反馈｜你抓住了按值传参只改副本这一点，所以交换必须让函数直接读写原变量，说得很准。',
      '判定｜通过',
    ].join('\n'));
    await h.stopping(9);
    assert.equal((await h.tool('write')).kind, 'allow', '补课后的新题答对才解锁');
  } finally {
    // 确认共享引擎确实在隔离目录落库，没有碰生产学习数据库。
    assert.equal(existsSync(join(root, 'lessons.sqlite')), true);
  }
});

test('执行器不可用：对话仍继续，但写操作按故障安全全部拒绝且绝不伪通过', async () => {
  const root = mkdtempSync(join(tmpdir(), 'teach-gate-fault-'));
  try {
    const h = createHost({
      enginePath: join(root, 'missing-hook.mjs'),
      lessonTestRoot: join(root, 'state'),
    });
    const d = await h.preStep(1, [h.user('帮我实现一个二分查找并讲清楚边界条件。')]);
    assert.equal(d.kind, 'enter', '对话不因执行器故障中断');
    assert.equal(d.messages.length, 2);
    const note = h.injected(d)[0].content[0].text;
    assert.ok(note.includes('学习门禁执行器暂不可用'));
    assert.ok(note.includes('禁止声称') || note.includes('请勿声称'));

    assert.equal((await h.tool('read')).kind, 'allow', '只读仍可用');
    for (const name of ['write', 'pwsh', 'run_code', 'todo_write']) {
      const decision = await h.tool(name);
      assert.equal(decision.kind, 'deny', name + ' 故障时必须 fail-closed');
      assert.ok(decision.reason.includes('锁定') || decision.reason.includes('不可用') || decision.reason.includes('拒绝'));
    }

    await h.assistant(1, '引用｜帮我实现一个二分查找并讲清楚边界条件\n反馈｜你已经把需求说清楚了，接下来先看边界怎么处理。\n判定｜通过');
    await h.stopping(1);
    assert.equal(h.steered.length, 0);
    assert.equal((await h.tool('write')).kind, 'deny');
    assert.equal(existsSync(join(root, 'state', 'lessons.sqlite')), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
