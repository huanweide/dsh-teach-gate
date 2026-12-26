/**
 * dsh-teach-gate · pure policy / text helpers.
 *
 * No I/O here so every decision below can be unit tested without loading DSH.
 * The shared engine remains the single owner of lesson state, grading records
 * and the final allow/deny decision.
 */
import { randomUUID } from 'node:crypto';

/** Tools proven to only read data (never write the workspace or drive a model). */
export const READ_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep',
  'web_search', 'web_fetch', 'skill', 'load_workspace_dependencies',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'list_agents', 'list_subagent_models', 'job_list', 'job_output',
  'cordis_inspect', 'get_goal',
  'mcp__agent-studio__studio_state', 'mcp__agent-studio__studio_ui',
  'mcp__agent-studio__studio_brief', 'mcp__agent-studio__studio_feedback',
]);

/**
 * Conversation/plan/context helpers. They are not proven read-only, so the
 * guard does NOT let them bypass the shared engine; while a lesson is pending
 * the engine denies them like any other non-read tool. The label only records
 * that they are not workspace mutations.
 */
export const NEUTRAL_TOOLS = new Set([
  'ask_user_question', 'todo_write', 'present', 'wait_agent',
  'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
]);

/**
 * Fail-closed classification: anything not proven read-only or neutral counts
 * as a mutation. That includes terminals, patches, subagents, MCP tools from
 * unknown servers, `claude_code`, `workflow`, and the arbitrary-code entries
 * `run_code` / `cua_run_code`.
 *
 * @param {string} name tool name as exposed by the registry
 * @returns {'read' | 'neutral' | 'mutate'}
 */
export function classifyTool(name) {
  const n = String(name ?? '').trim();
  if (READ_TOOLS.has(n)) return 'read';
  if (NEUTRAL_TOOLS.has(n)) return 'neutral';
  return 'mutate';
}

/** Only `type: 'text'` blocks are visible content; reasoning blocks are excluded. */
export function visibleText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/**
 * Describe a user-role message without touching non-text payloads.
 * @returns {{text: string, attachments: number}}
 */
export function userTextInfo(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return {
    text: visibleText(message),
    attachments: content.filter((b) => b && b.type !== 'text').length,
  };
}

/** Genuine human input only: user role, kind 'user', non-empty text, root session. */
export function isGenuineUserMessage(message, sessionHeader = {}) {
  if (!message || message.role !== 'user') return false;
  if (message.source?.kind !== 'user') return false;
  if (sessionHeader.origin === 'subagent') return false;
  if ((sessionHeader.delegationDepth ?? 0) > 0) return false;
  return userTextInfo(message).text.trim().length > 0;
}

/** Final assistant visible text. Reasoning, tool calls and tool results never enter. */
export function assistantVisibleText(message) {
  if (!message || message.role !== 'assistant') return '';
  return visibleText(message);
}

/**
 * Parse the engine's three full-width-pipe lines the same way hook.mjs does.
 * @returns {{quote: string, feedback: string, verdict: string}}
 */
export function parseGradingFields(text) {
  const cleaned = String(text ?? '').replaceAll('**', '').replace(/^\s*[-*•] +\s*/gm, '');
  const field = (k) => cleaned
    .match(new RegExp('(?:^|\\n)\\s*' + k + '[｜|：:]\\s*([^\\n]+)'))?.[1].trim() || '';
  return {
    quote: field('引用').replace(/^[「“"]|[」”"]$/g, ''),
    feedback: field('反馈'),
    verdict: field('判定').replace(/[。.!！]+$/g, ''),
  };
}

const PURE_SKIP = /^(?:请|直接|那就|好|好了|我懂了|我知道了|跳过|别讲了|继续|下一题|下一个|做|开发|功能|往下|吧|[。！!，,\s])+$/i;
const ACK_ONLY = /^(?:好|好的|嗯|嗯嗯|明白|明白了|懂了|知道了|可以|行|ok|okay|收到|谢谢|没了|没有|不知道|不会|对|对的|是的)[。.!！,，~～\s]*$/i;
const SKIP_OR_NEXT = /^(?:那)?(?:继续|接着|往下|下一个|下一题|换一个|换一题|跳过|开始下一个|做下一个|开始下一题|我们做下一)(?:吧|啊)?(?:的)?(?:功能|模块|任务|题|题目|项目|部分|内容|吧|。|，)?/;
const REQUEST_START = /^(?:那|好[，,]?\s*)?(?:请)?(?:帮我|帮忙|给我|麻烦|请你?|继续|开始|先|直接)?\s*(?:开发|实现|重构|编写|写一?个|写个|做一个?个|修复|修改|改动|创建|新建|删除|删掉|安装|部署|配置|优化|改一下|看一下|看看|查一下|检查一下|生成一个?|设计一个?|搭建|整理一下?|重写)/;
const TASK_ASK = /(?:帮我|给我|请你?|麻烦你?|能不能|可以帮).{0,12}(?:写|做|实现|开发|重构|改|修|生成|查|找|优化|安装|部署|配置|删除|画|出)/;
const HAS_REASONING = /因为|所以|由于|是指|指的是|意思是|意味着|会导致|就会|才能|需要先|靠的是|结果是|这一步|也就是说|公式|等于|大于|小于|阈值|条件是/;

/**
 * Adapter-side guard for one narrow question: may a verdict of "通过" be
 * forwarded at all? It is deliberately NOT a grader. A false answer with
 * proper explanation still reaches the shared engine and the model's verdict
 * decides. This only stops the model from "passing" a skip/new-task/follow-up
 * question that is not an attempt at the pending question.
 *
 * @returns {{ok: boolean, reason: string}}
 */
export function looksLikeAnswer(input) {
  const raw = String(input ?? '');
  const p = raw.trim();
  if (!p) return { ok: false, reason: '没有文字作答（空输入或仅附件）' };
  if (p.length < 4) return { ok: false, reason: '回答不足四个字符，共享引擎不能核对连续原话；不能补字伪造' };
  if (PURE_SKIP.test(p)) return { ok: false, reason: '只是跳过、继续或答应，没有作答内容' };
  if (ACK_ONLY.test(p)) return { ok: false, reason: '只是应声或表示知道了，没有作答内容' };
  if (SKIP_OR_NEXT.test(p)) return { ok: false, reason: '是要求推进下一项任务，不是对当前题的作答' };
  if (/[?？]\s*$/.test(p)) return { ok: false, reason: '是在追问，不是作答' };
  if (REQUEST_START.test(p) && !HAS_REASONING.test(p)) return { ok: false, reason: '是新的任务指令，不是对当前题的作答' };
  if (TASK_ASK.test(p) && !HAS_REASONING.test(p)) return { ok: false, reason: '是新的任务请求，不是对当前题的作答' };
  return { ok: true, reason: '' };
}

/**
 * Extra visible note when the engine cannot be reached. Actual write denial is
 * enforced by tools/pre-execute failing closed, not by the model's promise.
 */
export const FAULT_NOTE = [
  '学习门禁执行器暂不可用。',
  '本轮所有改写类工具已按故障安全策略锁定；仍可对话讲解、提问与读取资料。',
  '请勿声称已完成判卷、通过或已写入学习记录。',
].join('');

const DEEP_FREEZE = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) DEEP_FREEZE(v);
    Object.freeze(value);
  }
  return value;
};

/** A plugin-sourced user-role message: never mistaken for genuine user input. */
export function makeGateMessage(text, kind = 'teach-gate') {
  return DEEP_FREEZE({
    id: randomUUID(),
    role: 'user',
    source: { kind },
    content: [{ type: 'text', text }],
  });
}

export function inadmissibleVerdictNote(reason) {
  return '学习门禁：本轮用户输入不是对当前练习的作答（' + reason + '）。'
    + '不能判定通过，也不要替斯瑞作答或推进新功能。'
    + '请先具体肯定他说对的那一小步，再用亲切的语气只追问当前这一题，等斯瑞用自己的话回答后再判卷。写操作仍然锁定。';
}

export function engineDenyReason(engineReason) {
  return String(engineReason || '待复述：请先在对话里讲解或判卷。');
}

/**
 * Extract the one-line lesson question from the engine's additionalContext so
 * an inadmissible-pass correction can name it without reading the database.
 */
export function questionFromContext(context) {
  const s = String(context ?? '');
  const m = s.match(/本题：([^\n]+)/);
  return m ? m[1].trim() : '';
}
