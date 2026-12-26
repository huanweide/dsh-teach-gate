/**
 * Thin process adapter around the shared lesson engine
 * (agent-studio/scripts/teaching/hook.mjs).
 *
 * - fixed Node executable + argv array (no shell, spaces/Chinese in paths safe)
 * - one JSON stdin payload per call, one JSON stdout object expected
 * - production never sets LESSON_TEST_ROOT; tests may point at an isolated root
 * - all failures are returned as {ok:false}; callers fail closed for writes
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Default layout expected by a local checkout: sibling `agent-studio` directory. */
export const DEFAULT_ENGINE_PATH = process.env.DSH_TEACH_GATE_ENGINE
  || resolve(PACKAGE_ROOT, '..', 'agent-studio', 'scripts', 'teaching', 'hook.mjs');
export const DEFAULT_NODE_PATH = process.env.DSH_TEACH_GATE_NODE
  || 'C:/Program Files/nodejs/node.exe';

export function resolveConfig(config = {}) {
  const pick = (v, d) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : d);
  const timeout = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 5000;
  return {
    enginePath: pick(config.enginePath, DEFAULT_ENGINE_PATH),
    nodePath: pick(config.nodePath, DEFAULT_NODE_PATH),
    client: pick(config.client, 'dsh'),
    // undefined keeps the engine's production default (~/.shared-agents/learning-state)
    testRoot: typeof config.lessonTestRoot === 'string' && config.lessonTestRoot.trim() !== ''
      ? config.lessonTestRoot.trim() : undefined,
    timeoutMs: Math.min(Math.max(Math.round(timeout), 500), 30000),
  };
}

function tail(text, max = 240) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(-max) : s;
}

export function createEngine(configInput = {}) {
  const cfg = resolveConfig(configInput);
  let availabilityCache = null;

  function checkPaths() {
    if (availabilityCache) return availabilityCache;
    if (!isAbsolute(cfg.nodePath) || !isAbsolute(cfg.enginePath)) {
      availabilityCache = { ok: false, error: 'nodePath 和 enginePath 必须是绝对路径' };
    } else if (!existsSync(cfg.nodePath)) {
      availabilityCache = { ok: false, error: '固定 Node 不存在：' + cfg.nodePath };
    } else if (!existsSync(cfg.enginePath)) {
      availabilityCache = { ok: false, error: '共享引擎不存在：' + cfg.enginePath };
    } else {
      availabilityCache = { ok: true };
    }
    return availabilityCache;
  }

  /**
   * @param {'UserPromptSubmit'|'PreToolUse'|'Stop'} event hooked lifecycle event
   * @param {object} input payload fields (cwd, session_id, ...)
   * @returns {{ok: true, event: string, output: any} | {ok: false, error: string}}
   */
  function call(event, input) {
    const paths = checkPaths();
    if (!paths.ok) return { ok: false, error: paths.error };
    const env = { ...process.env };
    // Production must never inherit a stray test root from the parent shell.
    if (cfg.testRoot === undefined) delete env.LESSON_TEST_ROOT;
    else env.LESSON_TEST_ROOT = cfg.testRoot;
    const payload = JSON.stringify(input ?? {});
    let res;
    try {
      res = spawnSync(cfg.nodePath, [cfg.enginePath, cfg.client, event], {
        input: payload,
        encoding: 'utf8',
        env,
        timeout: cfg.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      return { ok: false, error: '启动共享引擎失败：' + (error && error.code ? error.code : 'unknown') };
    }
    if (res.error) {
      const code = res.error.code || res.error.name || 'spawn-error';
      return { ok: false, error: '共享引擎执行失败：' + code };
    }
    if (res.status !== 0) {
      return { ok: false, error: '共享引擎退出码 ' + String(res.status) + (res.stderr ? '：' + tail(res.stderr) : '') };
    }
    const stdout = String(res.stdout ?? '').trim();
    if (!stdout) return { ok: false, error: '共享引擎没有返回 JSON' };
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { return { ok: false, error: '共享引擎输出不是合法 JSON：' + tail(stdout) }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '共享引擎输出不是 JSON 对象' };
    }
    return { ok: true, event, output: parsed };
  }

  function promptSubmit(input) {
    const r = call('UserPromptSubmit', input);
    if (!r.ok) return r;
    const ctx = r.output.hookSpecificOutput;
    if (!ctx || typeof ctx.additionalContext !== 'string' || !ctx.additionalContext.trim()) {
      return { ok: false, error: 'UserPromptSubmit 返回缺少 additionalContext' };
    }
    return { ok: true, additionalContext: ctx.additionalContext };
  }

  /** A mutating tool is always presented as a write-shaped tool to the engine. */
  function pretool(input) {
    const r = call('PreToolUse', input);
    if (!r.ok) return r;
    const out = r.output;
    if (Object.keys(out).length === 0) return { ok: true, deny: false, reason: '' };
    const specific = out.hookSpecificOutput;
    if (specific && specific.permissionDecision === 'deny') {
      const reason = typeof specific.permissionDecisionReason === 'string' && specific.permissionDecisionReason.trim()
        ? specific.permissionDecisionReason.trim()
        : '待复述：请先在对话讲解或判卷。';
      return { ok: true, deny: true, reason };
    }
    return { ok: false, error: 'PreToolUse 返回了无法识别的内容' };
  }

  function stop(input) {
    const r = call('Stop', input);
    if (!r.ok) return r;
    const out = r.output;
    if (Object.keys(out).length === 0) return { ok: true, decision: 'none', reason: '' };
    if (out.decision === 'block' && typeof out.reason === 'string' && out.reason.trim()) {
      return { ok: true, decision: 'block', reason: out.reason };
    }
    return { ok: false, error: 'Stop 返回了无法识别的内容' };
  }

  return { call, promptSubmit, pretool, stop, config: cfg };
}

/** Last-resort check used only when someone wants to inspect config without spawning. */
export function enginePathExists(nodePath, enginePath) {
  return existsSync(nodePath) && existsSync(enginePath);
}

/** Resolve a possibly relative configured path for tests. */
export function absolutePath(p) {
  return resolve(p);
}
