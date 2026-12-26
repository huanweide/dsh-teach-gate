/**
 * dsh-teach-gate · native DeepSeek Harness teaching gate.
 *
 * Lifecycle mapping (DSH events -> shared lesson engine hook events):
 *   agent/pre-step (claimed genuine user message) -> UserPromptSubmit
 *   tools/pre-execute (non-read tool)             -> PreToolUse
 *   agent/turn-stopping (final visible text once)  -> Stop
 *
 * The plugin never opens or writes the lesson database. All lesson state,
 * quote grounding and pass/retry decisions stay inside the shared engine.
 */
import {
  FAULT_NOTE,
  assistantVisibleText,
  classifyTool,
  engineDenyReason,
  inadmissibleVerdictNote,
  isGenuineUserMessage,
  looksLikeAnswer,
  makeGateMessage,
  parseGradingFields,
  questionFromContext,
  userTextInfo,
} from './lib/core.js';
import { createEngine } from './lib/engine.js';

export const name = 'dsh-teach-gate';
export const inject = [];

const MAX_TRACKED = 400;

function logError(...args) {
  try { console.error('[teach-gate]', ...args); } catch { /* logging must never break the loop */ }
}

function boundedAdd(set, value) {
  set.add(value);
  if (set.size > MAX_TRACKED) {
    const first = set.values().next().value;
    set.delete(first);
  }
}

export function apply(ctx, config = {}) {
  const engine = createEngine(config || {});
  const states = new Map();

  function getState(session) {
    const sid = String(session?.id ?? 'unknown-session');
    let st = states.get(sid);
    if (!st) {
      st = {
        sid,
        cwd: typeof session?.header?.cwd === 'string' ? session.header.cwd : '',
        lastAssistant: new Map(),
        forwardedPromptIds: new Set(),
        forwardedStops: new Set(),
        steeredTurns: new Set(),
        current: null,
        lastQuestion: '',
        degradedTurn: null,
      };
      states.set(sid, st);
    } else if (!st.cwd && typeof session?.header?.cwd === 'string') {
      st.cwd = session.header.cwd;
    }
    return st;
  }

  function cwdOf(st, agent) {
    return st.cwd || (typeof agent?.session?.header?.cwd === 'string' ? agent.session.header.cwd : '') || process.cwd();
  }

  function steer(agent, message) {
    try {
      agent.steer(message);
      return true;
    } catch (error) {
      logError('steer failed:', error && error.message ? error.message : String(error));
      return false;
    }
  }

  // ---- remember only the final assistant visible text per turn -------------
  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event) return;
      const st = getState(session);
      if (event.type === 'assistant/message') {
        const d = event.data || {};
        const turn = d.turn;
        if (!Number.isInteger(turn)) return;
        st.lastAssistant.set(turn, {
          id: String(d.message?.id ?? ('turn-' + turn + '-step-' + String(d.step ?? '?'))),
          text: assistantVisibleText(d.message),
        });
        // Keep only the newest handful of turns.
        if (st.lastAssistant.size > 8) {
          const oldest = [...st.lastAssistant.keys()].sort((a, b) => a - b)[0];
          st.lastAssistant.delete(oldest);
        }
      } else if (event.type === 'workspace-root/change') {
        const next = event.data && event.data.cwd;
        if (typeof next === 'string' && next.trim() !== '') st.cwd = next;
      }
    } catch (error) {
      logError('session/event handler failed:', error && error.message ? error.message : String(error));
    }
  });

  // ---- UserPromptSubmit: exactly once per genuine human message ------------
  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload && payload.agent;
    const st = agent ? getState(agent.session) : null;
    const candidates = [];
    try {
      if (st && agent && !(payload.signal && payload.signal.aborted)) {
        for (const message of payload.messages || []) {
          if (!isGenuineUserMessage(message, agent.session?.header)) continue;
          const info = userTextInfo(message);
          candidates.push({ message, text: info.text.trim(), attachments: info.attachments });
        }
      }
    } catch (error) {
      logError('pre-step scan failed:', error && error.message ? error.message : String(error));
    }

    const decision = await next();
    if (!st || !decision || decision.kind !== 'enter') return decision;
    if (payload.signal && payload.signal.aborted) return decision;
    if (candidates.length === 0) return decision;

    const additions = [];
    let anyFault = false;
    for (const c of candidates) {
      const messageId = String(c.message.id);
      if (st.forwardedPromptIds.has(messageId)) continue;
      boundedAdd(st.forwardedPromptIds, messageId);

      st.current = {
        turn: payload.turn,
        messageId,
        prompt: c.text,
        attachments: c.attachments,
        at: Date.now(),
      };
      let result;
      try {
        result = engine.promptSubmit({ cwd: cwdOf(st, agent), session_id: st.sid, prompt: c.text });
      } catch (error) {
        result = { ok: false, error: error && error.message ? error.message : String(error) };
      }
      if (result.ok) {
        st.lastQuestion = questionFromContext(result.additionalContext);
        additions.push(makeGateMessage(result.additionalContext));
      } else {
        anyFault = true;
        st.degradedTurn = payload.turn;
        additions.push(makeGateMessage(FAULT_NOTE));
        logError('UserPromptSubmit failed:', result.error);
      }
    }
    if (!anyFault && st.degradedTurn !== null && st.degradedTurn === payload.turn) st.degradedTurn = null;
    if (additions.length === 0) return decision;
    return { ...decision, messages: [...decision.messages, ...additions] };
  });

  // ---- PreToolUse: only proven non-mutating tools skip the engine ----------
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (!exec) return next();
      // Only proven read-only tools bypass the shared engine. Neutral helpers
      // (todo/present/compress/ask) still go through it and are denied while
      // a lesson is pending, matching hook.mjs's "!read" rule exactly.
      if (classifyTool(exec.name) === 'read') return next();
      const agent = exec.agent;
      if (!agent) return next(); // host-internal call with no agent/workspace context
      const st = getState(agent.session);

      if (st.degradedTurn !== null) {
        return {
          kind: 'deny',
          reason: '学习门禁执行器本轮不可用，已按故障安全锁定改写类工具；仍可对话讲解、重答与读取资料。',
        };
      }

      let result;
      try {
        result = engine.pretool({
          cwd: cwdOf(st, agent),
          session_id: st.sid,
          tool_name: 'Write', // canonical mutation marker: denies when pending, otherwise makes the turn teachable
          tool_input: {},
        });
      } catch (error) {
        result = { ok: false, error: error && error.message ? error.message : String(error) };
      }
      if (!result.ok) {
        logError('PreToolUse failed:', result.error);
        return {
          kind: 'deny',
          reason: '学习门禁暂时不可用，已按故障安全拒绝改写类工具（' + String(exec.name) + '）；仍可对话讲解与读资料。',
        };
      }
      if (result.deny) return { kind: 'deny', reason: engineDenyReason(result.reason) };
      return next();
    } catch (error) {
      logError('pre-execute guard failed:', error && error.message ? error.message : String(error));
      return { kind: 'deny', reason: '学习门禁内部错误，已按故障安全拒绝改写类工具；仍可对话讲解与读资料。' };
    }
  });

  // ---- Stop: final visible text of this turn, never reasoning/tool output ---
  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      if (!payload || !payload.agent || !payload.agent.session) return;
      if (payload.signal && payload.signal.aborted) return;
      const agent = payload.agent;
      const st = getState(agent.session);
      const turn = payload.turn;
      if (!st.current || st.current.turn !== turn) return; // no genuine user prompt forwarded for this turn
      const assistant = st.lastAssistant.get(turn);
      if (!assistant || !assistant.id || !assistant.text.trim()) return; // nobody answered / no visible text

      // A degraded turn is not sent to Stop at all: the engine never saw its prompt.
      if (st.degradedTurn === turn) return;

      const stopKey = st.sid + ':' + String(turn) + ':' + assistant.id;
      if (st.forwardedStops.has(stopKey)) return; // duplicate callback for the same assistant message
      const alreadySteered = st.steeredTurns.has(turn);

      const fields = parseGradingFields(assistant.text);
      if (fields.verdict === '通过') {
        const admissible = looksLikeAnswer(st.current.prompt);
        if (!admissible.ok) {
          // Never forward a pass for a skip / new task / question-only input.
          if (!alreadySteered) {
            boundedAdd(st.steeredTurns, turn);
            const note = inadmissibleVerdictNote(admissible.reason)
              + (st.lastQuestion ? ' 当前题：' + st.lastQuestion : '');
            steer(agent, makeGateMessage(note));
          }
          return;
        }
      }

      boundedAdd(st.forwardedStops, stopKey);
      let result;
      try {
        result = engine.stop({
          cwd: cwdOf(st, agent),
          session_id: st.sid,
          last_assistant_message: assistant.text,
          stop_hook_active: alreadySteered,
        });
      } catch (error) {
        result = { ok: false, error: error && error.message ? error.message : String(error) };
      }
      if (!result.ok) {
        logError('Stop failed:', result.error);
        return; // fail closed via the guard; never claim pass locally
      }
      if (result.decision === 'block' && !alreadySteered) {
        // One correction step per turn: the next Stop carries stop_hook_active=true.
        boundedAdd(st.steeredTurns, turn);
        steer(agent, makeGateMessage(result.reason));
      }
    } catch (error) {
      logError('turn-stopping handler failed:', error && error.message ? error.message : String(error));
    }
  });
}
