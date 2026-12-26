import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, DEFAULT_NODE_PATH } from '../lib/engine.js';
import { parseGradingFields } from '../lib/core.js';

const CWD = 'C:/fixture/shared-lesson-demo';

function teaching(question) {
  return [
    '专业表达｜机械按键会弹跳，需要等信号稳定后再确认电平。',
    '原理｜触点短时反复通断会产生多个边沿，延时确认只认稳定电平，因此不会把一次按下算成多次。',
    '请复述：' + question,
  ].join('\n');
}

function answer(quote, feedback, verdict = '通过') {
  return ['引用｜' + quote, '反馈｜' + feedback, '判定｜' + verdict].join('\n');
}

test('共享引擎原始行为：跨客户端可续判；规范短跳过已拦；夹带私货的非规范跳过仍可被模型假通过', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teach-gate-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const dsh = createEngine({ client: 'dsh', nodePath: DEFAULT_NODE_PATH, lessonTestRoot: root });
  const claude = createEngine({ client: 'claude', nodePath: DEFAULT_NODE_PATH, lessonTestRoot: root });

  // DSH 出题，产生待复述。
  let r = dsh.promptSubmit({ cwd: CWD, session_id: 'dsh-a', prompt: '教我按键消抖' });
  assert.equal(r.ok, true);
  assert.match(r.additionalContext, /请复述/);
  let s = dsh.stop({ cwd: CWD, session_id: 'dsh-a', last_assistant_message: teaching('按键消抖的延时必须大于什么时间？'), stop_hook_active: false });
  assert.deepEqual(s, { ok: true, decision: 'none', reason: '' });
  assert.equal(dsh.pretool({ cwd: CWD, session_id: 'dsh-a', tool_name: 'Write', tool_input: {} }).deny, true);

  // 换 Claude 作答并判通过：同一 cwd 的待复述对另一客户端可见，可解锁。
  r = claude.promptSubmit({ cwd: CWD, session_id: 'claude-b', prompt: '延时需要大于抖动时间，因为抖动结束前电平还不稳定。' });
  assert.equal(r.ok, true);
  assert.match(r.additionalContext, /本题：/);
  s = claude.stop({ cwd: CWD, session_id: 'claude-b', last_assistant_message: answer('延时需要大于抖动时间', '你先抓住了抖动期间电平不稳定这一点，所以等待时间必须盖过抖动，因果说清楚了。'), stop_hook_active: false });
  assert.deepEqual(s, { ok: true, decision: 'none', reason: '' });
  assert.equal(dsh.pretool({ cwd: CWD, session_id: 'dsh-a', tool_name: 'Write', tool_input: {} }).deny, false, '跨客户端判通过后解锁');

  // 重新出题。
  r = claude.promptSubmit({ cwd: CWD, session_id: 'claude-b', prompt: '再教我为什么要消抖' });
  assert.equal(r.ok, true);
  s = claude.stop({ cwd: CWD, session_id: 'claude-b', last_assistant_message: teaching('为什么一次按下会被记成多次？'), stop_hook_active: false });
  assert.equal(s.decision, 'none');
  assert.equal(dsh.pretool({ cwd: CWD, session_id: 'dsh-a', tool_name: 'Write', tool_input: {} }).deny, true);

  // 共享引擎已自带规范短跳过防护：纯“继续下一个功能”不建可引用片段，假通过会被 block。
  const skip = '继续下一个功能';
  r = dsh.promptSubmit({ cwd: CWD, session_id: 'dsh-a', prompt: skip });
  assert.equal(r.ok, true);
  const fake = answer('继续下一个功能', '你已经理解了这个原理，不需要再回答，可以直接继续下一个功能。');
  assert.equal(parseGradingFields(fake).verdict, '通过');
  s = dsh.stop({ cwd: CWD, session_id: 'dsh-a', last_assistant_message: fake, stop_hook_active: false });
  assert.equal(s.decision, 'block', '原始引擎会拦住规范短跳过');
  assert.equal(dsh.pretool({ cwd: CWD, session_id: 'dsh-a', tool_name: 'Write', tool_input: {} }).deny, true);

  // 仍存在的原始引擎缺口：非规范跳过句子不匹配共享引擎的整句白名单，会建立可引用片段；
  // 若模型对这类推进指令也给三行并判通过，原始引擎会解锁。DSH 适配器先拦下判定通过。
  const softSkip = '继续下一个功能吧，先别管上一题了，直接做吧';
  r = dsh.promptSubmit({ cwd: CWD, session_id: 'dsh-a', prompt: softSkip });
  assert.equal(r.ok, true);
  const fake2 = answer('继续下一个功能', '你已经理解了这个原理，不需要再回答，可以直接继续下一个功能。');
  s = dsh.stop({ cwd: CWD, session_id: 'dsh-a', last_assistant_message: fake2, stop_hook_active: false });
  assert.deepEqual(s, { ok: true, decision: 'none', reason: '' }, '原始引擎确实会放行非规范跳过：这是必须由适配层拦截的缺口');
  assert.equal(dsh.pretool({ cwd: CWD, session_id: 'dsh-a', tool_name: 'Write', tool_input: {} }).deny, false, '原始引擎已被假通过解锁');
});

test('共享引擎原始行为：旧题答案引用在新题轮次不成立，不能解锁', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teach-gate-engine-old-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const e = createEngine({ client: 'dsh', nodePath: DEFAULT_NODE_PATH, lessonTestRoot: root });
  let r = e.promptSubmit({ cwd: CWD, session_id: 's1', prompt: '教我按键为什么要延时确认' });
  assert.equal(r.ok, true);
  assert.equal(e.stop({ cwd: CWD, session_id: 's1', last_assistant_message: teaching('为什么延时确认可以避开弹跳？'), stop_hook_active: false }).decision, 'none');

  const oldAnswer = '因为触点抖完才稳定，所以要等抖动过去再确认。';
  const fakeOnNewTurn = answer('因为触点抖完才稳定', '你抓住了抖动结束后电平才稳定这一点，延时就是等它过去，因果说清了。');
  r = e.promptSubmit({ cwd: CWD, session_id: 's1', prompt: '顺便问一下，今晚吃什么好？' });
  assert.equal(r.ok, true);
  const s = e.stop({ cwd: CWD, session_id: 's1', last_assistant_message: fakeOnNewTurn, stop_hook_active: false });
  assert.equal(s.ok, true);
  if (s.decision === 'block') assert.ok(s.reason.length > 0);
  // 要么引擎直接拦下（block），要么未解锁；无论如何写工具必须仍然被拒绝。
  assert.equal(e.pretool({ cwd: CWD, session_id: 's1', tool_name: 'Write', tool_input: {} }).deny, true, '旧轮次的原话不能给新题解锁');
  assert.ok(oldAnswer.length >= 4);
});
