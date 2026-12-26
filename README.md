# dsh-teach-gate

> 给 DeepSeek Harness（DSH）装上真正的教学门禁：没复述通过，写工具就不解锁。

[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-Host%20plugin-4f46e5)](https://github.com/deepseek-ai)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.19-22.19?color=339933&logo=node.js)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-MVP-f59e0b)

`dsh-teach-gate` 把 DSH 的真实用户输入、工具调用与最终可见文本接进外部共享教学引擎 `hook.mjs`：模型先教学 → 用户用自己的话**当轮复述** → 模型判通过，才解除写工具锁。它不靠模型“自报学会了”，也不把 reasoning 或工具输出当成用户的答案。

> 这是 Host 端适配插件（MVP），不是独立教学产品。教学/判卷规则在外部共享引擎里，本仓库不包含它；详见 [前置要求](#前置要求)。

## 特性

- **原生 DSH 事件接入**：`agent/pre-step`、`tools/pre-execute`、`agent/turn-stopping`，不改宿主打包文件、不改其它插件。
- **真实工具锁**：待复述未通过时，所有非只读工具（写文件、终端、`run_code`、MCP、子代理等）直接 `deny`；只读工具仍放行。
- **结束前纠偏**：把引擎的补讲/追问通过 `agent.steer` 送回模型，同一轮继续，不让“漏教”溜走。
- **判卷输入可信**：只转真人 `source.kind=user` 消息；只取助手最终 `text` 块，不把 `reasoning`、工具调用或工具结果当成本人作答。
- **防假通过**：跳过、追问、应声、新任务指令不承接“判定通过”，由适配层直接拦下。
- **故障封闭**：Node/引擎缺失、超时或非 JSON 输出时对话继续，但所有写工具拒绝，不伪判通过。
- **零第三方依赖、无安装脚本、不写凭据、不直接访问数据库**。

## 工作原理

```text
真人消息 ──agent/pre-step────────▶ UserPromptSubmit ──▶ 注入 teaching/review 上下文
工具请求 ──tools/pre-execute────▶ PreToolUse ────────▶ 非只读且待复述：deny
助手收尾 ──agent/turn-stopping──▶ Stop ───────────────▶ block → agent.steer 继续一步
                                                        通过 → 解除，下一轮写工具才放行
```

| 引擎事件 | DSH 落点 | 接入要点 |
|---|---|---|
| `UserPromptSubmit` | `agent/pre-step` | 只转 `role=user`、`source.kind=user`、有文字、根会话的已接收消息；同一 message id 只转一次；插件注入的上下文消息带 `source.kind=teach-gate`，不会反喂成真人输入。 |
| `PreToolUse` | `tools/pre-execute` | 只读白名单直接 `next()`；其余全部送引擎。锁定时返回 `{kind:'deny', reason}`；未锁定时由引擎标记本轮需要三行收尾（专业表达 / 原理 / 请复述）。 |
| `Stop` | `agent/turn-stopping` | 只处理本轮有真人提交、且助手最终有 `text` 块的收尾。只把最后一条 assistant 消息的 text 块送引擎；`reasoning`、tool call、tool result 全部排除。每轮最多 `steer` 一次，第二轮带 `stop_hook_active`，避免无限循环。 |

## 前置要求

- **DeepSeek Harness**：Host 端需暴露 `agent/pre-step`、`tools/pre-execute`、`agent/turn-stopping`（维护者实测版本 `0.3.0-rc.5`，插件校验 `engines.dsh >=0.3.0-rc.1 <0.4.0-0`）。
- **Node.js ≥ 22.19**（共享引擎使用 `node:sqlite`）；Windows 默认查找 `C:/Program Files/nodejs/node.exe`，可用配置/环境变量覆盖。
- **共享教学引擎**：`agent-studio/scripts/teaching/hook.mjs`（及它依赖的 SQLite 状态目录 `~/.shared-agents/learning-state/`）。本仓库**不包含**引擎实现；默认按“插件目录的同级 `agent-studio/`”解析，路径不同时请用 `enginePath` 或环境变量指定。
- 平台：当前只在 Windows 上实测。

## 安装

安装只影响指定 profile；不要直接改桌面应用独占的 `desktop` profile。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = $env:DSH_NODE_EXECUTABLE
$cli = "$env:DSH_INSTALL_DIR\lib\bin.js"

# 1) 新建隔离 headless profile（示例名，可换成你自己的）
& $exe $cli --profile teach-gate-sandbox --from-default-profile headless --dump-config

# 2) 安装本包（pnpm link，无安装脚本；自动写入该 profile 的 bundles）
& $exe $cli plugin --profile teach-gate-sandbox add "<ABSOLUTE_PATH_TO_REPO>"

# 3) 核对组合配置含 dsh-teach-gate
& $exe $cli --profile teach-gate-sandbox --dump-config | Select-String 'dsh-teach-gate'
```

也可以从 GitHub 安装：

```powershell
& $exe $cli plugin --profile teach-gate-sandbox add github:huanweide/dsh-teach-gate
```

从 git 安装后若默认 engines 校验不通过，请确认桌面运行时与 Node 版本，而不是换 PATH 上的旧 `dsh`。

### 回滚

接入已有 profile 前，先备份它的 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`（若有）。不要复制或上传 `.credentials.yaml`、API key、会话数据库。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = $env:DSH_NODE_EXECUTABLE
$cli = "$env:DSH_INSTALL_DIR\lib\bin.js"

& $exe $cli plugin --profile teach-gate-sandbox remove dsh-teach-gate
# 需要完全恢复时：还原备份文件，然后重启该 profile
```

插件不迁移、不删除共享引擎的学习数据。卸载后不再拦截任何工具。

## 配置

默认零配置。可在 `cordis.patch.yml` 的 `config: {}` 中填写：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enginePath` | string | 同级 `agent-studio/scripts/teaching/hook.mjs` 的绝对路径 | 共享引擎 `hook.mjs` |
| `nodePath` | string | `C:/Program Files/nodejs/node.exe` | 必须是支持 `node:sqlite` 的 Node 绝对路径 |
| `client` | string | `dsh` | 送给引擎的客户端名；跨端共用同一引擎状态 |
| `timeoutMs` | number | `5000` | 单次引擎调用超时，夹在 500–30000 ms |
| `lessonTestRoot` | string | 未设置 | **仅测试用**；设置后覆盖引擎 `LESSON_TEST_ROOT`，生产不要填 |

也可用环境变量设置路径：`DSH_TEACH_GATE_ENGINE`、`DSH_TEACH_GATE_NODE`（绝对路径）。

## 安全边界

- **只读白名单**：`lib/core.js` 的 `READ_TOOLS` 只放行已核对为读取/检索的 DSH 工具与少数 `studio_*` 只读动作。`todo_write`、`present`、`compress`、`ask_user_question`、未知工具、MCP、`run_code`、`cua_run_code`、`claude_code`、`subagent`、`workflow`、终端命令全部按写类保守处理。
- **失败封闭**：引擎调用失败时，写类工具全部拒绝；只读工具仍放行；对话不会被卡死，也绝不会伪判通过。
- **命令安全**：`spawnSync` 使用固定绝对 Node 路径 + `shell:false` + UTF-8；用户文本只走 JSON stdin，不拼接命令行。生产不继承 `LESSON_TEST_ROOT`。
- **短答案限制**：引擎要求连续原话 4–100 字。1–3 字正确答案、纯公式、图片、语音目前不会承接“通过”；插件给出原因，不补字伪造引用。
- **非规范跳过**：共享引擎已拦规范的“继续下一个功能”；夹带私货的推进句可能骗过原始引擎，适配层 `looksLikeAnswer()` 在转发“模型判通过”前先拦截。
- **语义判卷仍是模型**：插件保证通道可信、格式与非作答伪装被拦，不保证模型判分永远正确。

## 自动测试

```powershell
cd "<ABSOLUTE_PATH_TO_REPO>"
node --test
```

- `test/core.test.mjs`：文本块隔离、真人来源过滤、工具分类、字段解析、非作答拦截。
- `test/plugin.test.mjs`：真实共享引擎 + 模拟 DSH 事件端到端：待复述锁定、只读放行、继续/跳过不判通过、reasoning 伪造通过无效、错答“重答”仍锁、答对解锁、漏教补课、执行器故障仍对话且写全拒。全部使用临时 `LESSON_TEST_ROOT`。
- `test/engine-gaps.test.mjs`：共享引擎跨客户端续判（DSH 出题、Claude 判卷可解锁）、旧轮次引用不能解锁、规范短跳过已拦，以及“非规范夹带句可被原始引擎假通过”的剩余缺口回归。

2026-12-26 维护者本机实跑：`tests 10 / pass 10 / fail 0`。

## 真机验收摘要

隔离 headless profile，真实 `deepseek-official/deepseek-flash`，2026-12-26：

1. “教我为什么按键需要消抖” → 模型主动教学并留下 `请复述｜老化按键抖动 30ms…`。
2. 续同一会话说“继续下一个功能” → **零工具调用**，只追问上一题。
3. 本人回答 30ms 题目 → 三行判卷 `判定｜通过`。
4. 请求创建文件 → `write` 成功、`read` 读到 `OK`，随后新教学题再次建立待复述。

结论：**教学 → 待复述上锁 → 跳题被拦 → 答对解锁 → 真正写入 → 新题再锁** 整条闭环在真实模型上跑通。跨进程续跑同一会话也已验证。

## 已知限制 / Roadmap

- [ ] 目前只交付 **DSH Host 端**；Claude Code、Codex 等仍需各自接同一引擎。
- [ ] 引擎按 **cwd** 共享一把锁：同 cwd 多个无关项目共用；切换 cwd 用新项目状态，没有按功能/题号隔离。
- [ ] 同一 cwd 并发窗口没有 pending 归属绑定：另一会话给出看似答案且模型判通过，可能清掉待复述。
- [ ] 语义判卷依赖模型，没有独立语义判分器。
- [ ] 不支持 1–3 字短答、公式等价、图片/语音作答（无 OCR/ASR 接入）。
- [ ] 不调用工作室、不写长期记忆、不同步工作室记录。
- [ ] 异常 Stop（助手只有 reasoning/tool-call、无可见文字）不建立 pending；后台任务与已放行工具不会在锁生效后被撤回。

## License

[MIT](LICENSE) © 2026 huanweide
