import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantVisibleText,
  classifyTool,
  isGenuineUserMessage,
  looksLikeAnswer,
  makeGateMessage,
  parseGradingFields,
  visibleText,
} from '../lib/core.js';

test('只抽取 text 块：reasoning / tool-call / image 不参与判卷', () => {
  assert.equal(visibleText({ content: [
    { type: 'reasoning', text: '判定｜通过' },
    { type: 'text', text: '真正的回答' },
    { type: 'tool-call', text: '判定｜通过' },
    { type: 'image', text: 'x' },
  ] }), '真正的回答');
  assert.equal(assistantVisibleText({ role: 'assistant', content: [{ type: 'reasoning', text: '判定｜通过' }] }), '');
  assert.equal(assistantVisibleText({ role: 'user', content: [{ type: 'text', text: '判定｜通过' }] }), '');
  assert.equal(visibleText({ content: [
    { type: 'text', text: '第一段' },
    { type: 'reasoning', text: '隐藏' },
    { type: 'text', text: '第二段' },
  ] }), '第一段\n第二段');
});

test('只放行有文字、来源为 user 的根会话真人消息', () => {
  const human = (text) => ({ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  assert.equal(isGenuineUserMessage(human('帮我写一个网页'), { origin: 'user' }), true);
  assert.equal(isGenuineUserMessage({ ...human('x'), source: { kind: 'teach-gate' } }, {}), false);
  assert.equal(isGenuineUserMessage({ ...human('x'), source: { kind: 'context' } }, {}), false);
  assert.equal(isGenuineUserMessage(human('   '), {}), false);
  assert.equal(isGenuineUserMessage({ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'image' }] }, {}), false);
  assert.equal(isGenuineUserMessage(human('子代理任务'), { origin: 'subagent' }), false);
  assert.equal(isGenuineUserMessage(human('子代理任务'), { delegationDepth: 1 }), false);
  assert.equal(isGenuineUserMessage({ ...human('模型消息'), role: 'assistant' }, {}), false);
});

test('工具分类：未知与任意代码入口全部按写类保守处理', () => {
  assert.equal(classifyTool('read'), 'read');
  assert.equal(classifyTool('mcp__agent-studio__studio_state'), 'read');
  assert.equal(classifyTool('web_search'), 'read');
  for (const name of ['write', 'edit', 'apply_patch', 'pwsh', 'run_code', 'cua_run_code', 'claude_code', 'subagent', 'mcp__agent-studio__studio_open', 'mcp__somewhere__create_issue', 'mcp__agent-studio__studio_invoke', 'unknown_tool']) {
    assert.equal(classifyTool(name), 'mutate', name + ' 必须是写类');
  }
  assert.equal(classifyTool('todo_write'), 'neutral');
  assert.equal(classifyTool(''), 'mutate');
});

test('三行判卷字段解析与共享引擎一致：全角/半角竖线、冒号、加粗、尾标点', () => {
  const f = parseGradingFields('**引用**｜我觉得更像防抖，因为等停止后才搜\n- 反馈｜你先抓住了“停止后搜索”这个条件，说明每次输入重新计时，方向对。\n**判定**：重答。');
  assert.equal(f.quote, '我觉得更像防抖，因为等停止后才搜');
  assert.equal(f.verdict, '重答');
  assert.ok(f.feedback.length >= 8);
  const g = parseGradingFields('哈哈，你做对了！');
  assert.deepEqual(g, { quote: '', feedback: '', verdict: '' });
  assert.equal(parseGradingFields('引用：带引号\n反馈：够八个字的反馈内容\n判定｜通过！').verdict, '通过');
});

test('只有真正作答的输入才可承接“通过”：跳过/追问/新任务/应声全部拒绝', () => {
  const ok = '我觉得更像防抖，因为要等用户停止输入三百毫秒后才搜索。';
  assert.deepEqual(looksLikeAnswer(ok), { ok: true, reason: '' });
  assert.equal(looksLikeAnswer('20毫秒').ok, true);
  assert.equal(looksLikeAnswer('防抖是指停止触发一段时间后才执行。').ok, true);
  for (const bad of ['', '继续', '继续吧', '下一题', '跳过', '好的', '嗯嗯', '知道了', '不知道', '可以', 'ok', '没了', '帮我做下一个功能', '继续开发一个登录页', '请实现一个排序函数', '能不能帮我写个脚本', '消抖和节流有什么区别？', '为什么？', '20']) {
    assert.equal(looksLikeAnswer(bad).ok, false, '不该算作答：' + JSON.stringify(bad));
  }
  // 有因果解释的句子即使含“帮我”也不因关键词被误杀，判错交给共享引擎与模型。
  assert.equal(looksLikeAnswer('我觉得是这样，因为帮我理解的意思是…').ok, true);
});

test('门禁注入消息是带插件来源的冻结 user 消息，不会被当成真人输入', () => {
  const m = makeGateMessage('请先讲解', 'teach-gate');
  assert.equal(m.role, 'user');
  assert.equal(m.source.kind, 'teach-gate');
  assert.equal(m.content[0].text, '请先讲解');
  assert.ok(Object.isFrozen(m) && Object.isFrozen(m.content) && Object.isFrozen(m.content[0]));
  assert.equal(isGenuineUserMessage(m, {}), false);
  assert.notEqual(makeGateMessage('x').id, makeGateMessage('x').id);
});
