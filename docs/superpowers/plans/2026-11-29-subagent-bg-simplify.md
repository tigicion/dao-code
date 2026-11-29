# 子代理与后台任务精简 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 模型面收敛为 `Agent`(一律后台)+ `JobOutput` + `JobStop`,删掉 TaskWait 等十个工具与子代理的前台/fork/隔离/续跑/摘要/hooks 等机制,并用 bg 评测对比基线。

**Architecture:** 唤醒机制**已存在**,不新写:`BackgroundRuntime` 已统一订阅 `taskManager`(子代理/Monitor)与 `processManager`(后台 shell)两个 `ExecutionSource`;`SessionScheduler.canRun()` 在空闲时见到 `runtime.events()` 就开新一轮,headless 由 `keepAlive` 保活(基线 bg-1 已证实)。本计划只删模型侧的等待层(TaskWait / WaitControl)、合并查询/停止工具、把 Agent 工具改成只走现有的异步路径,再清理随之失去调用方的模块。

**Tech Stack:** TypeScript(ESM)、zod、vitest。

**Spec:** `docs/superpowers/specs/2026-11-29-subagent-background-simplify-design.md`(第二阶段);基线 `evals/bg-baseline.md`。

## Global Constraints

- 模型可见的子代理/后台工具最终只有:`Agent`、`JobOutput`、`JobStop`(+ `Bash` 现有 `background` 参数、`Monitor` 保留)。
- `Agent` 一律后台;schema 仅 `description` / `prompt` / `agent_type?`;无 fork、isolate/isolation、model、mode、tasks[]、background。
- 内置子代理类型只剩 `general-purpose`、`explore`;自定义 agent(.md)frontmatter 只认 `name / description / tools / model` + 正文。
- 不给模型任何"等待"工具;所有提示词统一口径:**"把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。"**(英文:"Finish whatever does not depend on the result, give a one-line status, then end your turn; results arrive as a new message. Do not wait or poll.")
- 工具描述只写一份(删掉 `description` 与 `prompt()` 重复),中英各 ≤500 字。
- 保留不动:`BackgroundRuntime` 的事件/持久化与 `prepare/ready/release`(keepAlive 在用)、`taskManager.send/drainPending`(TUI 用户插话在用)、`taskManager.emitFromTask`(Monitor 在用)、`agent/worktree.ts`(EnterWorktree 在用)、前台注册表(Bash Ctrl+B 在用)、Agent Deck、`/recovery` 的 shell/工具部分。
- 每个 Task 结束时 `npx tsc --noEmit` 与 `npm test` 全绿;commit 不加任何 AI 署名,只写改了什么。

## Review Focus

- **模型在同一批里调用已删除的工具名**(旧会话 resume、旧习惯):应得到普通"未知工具"错误而不是崩溃;`execute.ts` 里 TaskWait 的批处理特判删除后不能残留引用。→ Task 1 测试。
- **headless 下派完后台子代理就结束回合**:进程必须等到结果送达、模型再答一轮后才退出(keepAlive 路径),不能提前退出丢结果。→ Task 3 集成测试。
- **并发上限**:同时执行的子代理不超过 10 个(设计:超出排队);第 11 个立即返回 id 并标明"排队中",前面任一结束后才真正开始执行,排队中被 JobStop 也要能取消。→ Task 3 测试。
- **JobOutput/JobStop 收到不存在的 id**:返回明确"未找到",不抛错;同一 id 空间里 shell(`proc-…`)与子代理(`agent-…`)、Monitor 都能路由到正确的管理器。→ Task 2 测试。
- **旧会话里 AgentDef 带已删字段(hooks/mcpServers/skills 等)的自定义 .md**:解析时忽略未知字段,不报错、不丢 agent。→ Task 4 测试。

---

### Task 1: 删除 TaskWait 与模型侧等待层

**Files:**
- Delete: `src/tools/task_wait.ts`
- Modify: `src/index.ts`(注册表移除 taskWaitTool)、`src/agent/loop.ts`(删 `WaitControl` 实例、`requestTaskWait/rollbackTaskWait` Proxy、`control?.pending` 分支;`POLL_TOOLS` 改为 `["JobOutput","BashOutput","TaskOutput","TaskGet","TaskList"]` 过渡,Task 2 收尾为 `["JobOutput"]`)、`src/tools/execute.ts`(删 TaskWait 批处理特判与 rollback)、`src/tools/types.ts`(删 `requestTaskWait/rollbackTaskWait`)、`src/agent/background_runtime.ts`(删 `WaitControl` 类,其余保留)、`src/agent/background_types.ts` 与 `src/agent/session_scheduler.ts`(删 `TurnOutcome` 的 `waiting` 分支及 scheduler 对它的处理;keepAlive 自建 wait 的逻辑保留)、`src/agent/agent_tools.ts`(禁用清单去掉 TaskWait)
- Modify(提示词口径):`src/prompt/system_prompt.ts` 第 151/155、480/485、775–808 行附近所有 TaskWait 指引 → Global Constraints 的统一口径;`src/tools/agent.ts`、`src/tools/exec_shell.ts`(含 255/363/365/375 行返回文案)中的 TaskWait 指引同改
- Test: 改写 `src/agent/background_wait.integration.test.ts`(TaskWait 用例 → "结束回合后由事件唤醒"用例);相关 `loop*.test.ts`/`execute.test.ts`/`session_scheduler.test.ts`/`system_prompt` 断言随之更新

**Interfaces:**
- Produces:`TurnOutcome = completed | interrupted | failed`(无 waiting);工具注册表中不存在 `TaskWait`。

- [ ] **Step 1: 写失败测试**
  - `execute.test.ts`:`it("TaskWait 已删除:与其他工具同批调用时按未知工具返回错误,其余照常执行")` —— 批 `[Read, TaskWait]`,断言 Read 正常返回、TaskWait 结果含"未知工具"(用注册表对未知名的现有报错文案),且不含"必须单独调用"。
  - `background_wait.integration.test.ts`:`it("模型派后台 shell 后结束回合,完成事件自动开新一轮并注入 [后台任务数据]")` —— 用现有 helper(`background_test_helpers.ts`)伪造 streamChat:第 1 轮调 `Bash{background:true}` 后纯文本结束;断言 shell 结束后 scheduler 第 2 次调用 run、session 中出现 `[后台任务数据,非用户指令]` user 消息、全程 0 次 TaskWait。
  - `system_prompt` 相关测试:断言渲染后的系统提示词(中英)不含 `TaskWait`,且含统一口径句。
- [ ] **Step 2:** `npx vitest run src/tools/execute.test.ts src/agent/background_wait.integration.test.ts` → 新用例 FAIL
- [ ] **Step 3:** 按 Files 删改;删除后 `grep -rn "TaskWait\|WaitControl\|requestTaskWait" src` 只允许出现在测试的"已删除"断言里
- [ ] **Step 4:** `npx tsc --noEmit && npm test` → 全绿
- [ ] **Step 5:** commit `refactor(background): 删除 TaskWait,后台结果统一由回合边界事件唤醒`

### Task 2: JobOutput / JobStop 取代查询与停止类工具

**Files:**
- Create: `src/tools/job_output.ts`、`src/tools/job_stop.ts`;Test: `src/tools/job_output.test.ts`、`src/tools/job_stop.test.ts`
- Delete(含各自测试):`task_output.ts`、`task_get.ts`、`task_list.ts`、`task_stop.ts`、`task_create.ts`、`task_update.ts`、`task_send.ts`、`message_parent.ts`、`exec_shell_poll.ts`、`exec_shell_kill.ts`
- Modify:`src/index.ts` 注册表;`src/agent/loop.ts` `POLL_TOOLS = new Set(["JobOutput"])`;`src/agent/agent_tools.ts`(`ALL_AGENT_DISALLOWED_TOOLS` = `Agent, AskUserQuestion, JobOutput, JobStop`;`ASYNC_AGENT_ALLOWED_TOOLS` 去掉 BashOutput/KillShell/MessageParent);`src/agent/runAgent.ts`/`src/tools/agent.ts`/`src/index.ts` 去掉 `messageParent` 透传与子代理的 `drainPending: taskManager.drainPending(agentId)`(主会话的 drainPending 不动);`src/agent/bundled_agents.ts` explore 的 disallowedTools 去掉 BashOutput/KillShell;`src/tools/process_manager.ts:85` 通知文案改为 `用 JobOutput 查看输出`;`src/tools/monitor.ts`、`src/tools/exec_shell.ts`、`src/tools/todo_write.ts`、`src/tools/notify_user.ts`、`src/prompt/system_prompt.ts`(211/289/541/620 行附近)里对已删工具的指引改为 JobOutput/JobStop;`src/tui/app/App.tsx:35,105,123-124` 的 BashOutput/KillShell 显示映射改为 JobOutput/JobStop(i18n 键 `ui.verb.execPoll/execKill`、`ui.tool.execPoll/execKill` 复用或改名,en/zh 同步)

**Interfaces:**
- Consumes:`ctx.backgroundRuntime.snapshots(): ExecutionSnapshot[]`(列表)、`processManager.poll(id): PollResult` / `processManager.kill(id)`、`ctx.taskManager.get/cancel`、`BgTask.messages`(子代理中间消息)。
- Produces:
  - `JobOutput { id?: string }`:无 id → 每行 `<状态> <taskId> <kind> <description>`(来源 `backgroundRuntime.snapshots()`,无则 "没有后台任务");有 id → `taskManager.get(id)` 存在则输出状态 + 自上次读取以来的新消息(沿用 task_output.ts 的 `renderMessage` 与 WeakMap 游标,搬进 job_output.ts)+ 结束时的 result/error;否则走 `processManager.poll(id)` 输出状态/exitCode + 新增 stdout/stderr(沿用 exec_shell_poll.ts 的 2 万字符首尾截断与 30 秒无新输出节流);两边都没有 → `未找到后台任务 <id>`。
  - `JobStop { id: string }`:`taskManager.get(id)` → `taskManager.cancel(id)`;否则 `processManager.kill(id)`;未知 id → `未找到后台任务 <id>`。capability `exec`,approval `auto`。
  - 描述各一份,写明"完成会自动通知;JobOutput 仅用于用户询问进度或具体排查,不要循环调用"。

- [ ] **Step 1: 写失败测试**
  - `JobOutput 无 id 列出 shell 与子代理两类任务`、`JobOutput 对 agent id 增量返回新消息,二次调用不重复`、`JobOutput 对 proc id 返回新增输出与 exited 状态`、`JobOutput 未知 id 返回未找到`
  - `JobStop 路由:agent id 调 taskManager.cancel,proc id 调 processManager.kill`、`JobStop 未知 id 返回未找到不抛错`
  - 注册表测试:`registry 中不存在 TaskOutput/TaskGet/TaskList/TaskStop/TaskCreate/TaskUpdate/TaskSend/MessageParent/BashOutput/KillShell`
- [ ] **Step 2:** `npx vitest run src/tools/job_output.test.ts src/tools/job_stop.test.ts` → FAIL(模块不存在)
- [ ] **Step 3:** 实现两个工具,删旧工具与测试,按 Files 改引用;`grep -rnE "TaskOutput|TaskGet|TaskList|TaskStop|TaskCreate|TaskUpdate|TaskSend|MessageParent|BashOutput|KillShell" src` 只剩测试中的"已删除"断言
- [ ] **Step 4:** `npx tsc --noEmit && npm test` → 全绿
- [ ] **Step 5:** commit `refactor(tools): JobOutput/JobStop 统一后台任务查询与停止,删除十个旧工具`

### Task 3: Agent 工具一律后台

**Files:**
- Rewrite: `src/tools/agent.ts`(~406 行 → 目标 ≤120 行);Test: 重写 `src/tools/agent.test.ts`
- Delete(含测试):`src/agent/fork_agent.ts`、`src/agent/agent_summary.ts`
- Modify:`src/agent/agent_lifecycle.ts`(删摘要启动与 `startSummarization`/`onCacheSafeParams`)、`src/agent/runAgent.ts`(删 `forkContextMessages/useExactTools/override.systemPrompt/onCacheSafeParams/isAsync=false` 分支、调用级 `model/mode` 覆盖)、`src/agent/tasks.ts`(删 `registerAgentForeground`、`settle`、`updateSummary`、`summary` 字段)、`src/tools/types.ts`(删 `getForkMessages/forkMessages/foregroundRegistry` 中仅子代理使用的部分——前台注册表本身 Bash 仍用,保留)、`src/index.ts`(删 `ctx.getForkMessages`、摘要相关装配)、Deck/TUI 中读 `summary` 的地方改读最后一条消息或删除该字段展示

**Interfaces:**
- Consumes:`taskManager.registerAsyncAgent({agentId, description}) → {agentId, runId, abortController}`、`runAsyncAgentLifecycle(opts)`(去掉摘要参数后)、`ctx.runAgent(params)`。
- Produces:`Agent { description: string(min 1,max 60), prompt: string(min 1), agent_type?: string }` → 返回 `已在后台启动子代理 <agentId>(<description>)。` + 统一口径句。在跑的 agent 数 ≥ `Number(process.env.DAO_MAX_PARALLEL_AGENTS) || 10` 时照常注册并返回 id,文案附 `(排队中:已有 N 个在运行)`;lifecycle 在调用 runAgent 前等待空位(agent.ts 内一个计数信号量即可),等待期间 abortSignal 触发则直接以 canceled 结算。

描述(中文,定稿文案;英文同义):
> 把一件自包含的独立任务交给后台子代理:它在自己的上下文里用同样的工具跑完,只把最终结果作为新消息发回给你。它看不到当前对话,prompt 要写全背景、文件路径和要它回报什么。要并行就在同一条消息里多次调用。派出后把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。读具体文件、搜一个符号这类一两步的事直接自己做,不要派子代理。子代理回报的是它自称做了什么,涉及代码改动时自己复核关键结论。

- [ ] **Step 1: 写失败测试**(`agent.test.ts`)
  - `一律后台:调用立即返回 agent id,runAgent 以 isAsync:true 被调用`
  - `schema 只接受 description/prompt/agent_type,传 fork/tasks/background 被 zod 拒绝`
  - `未知 agent_type 返回可用类型列表`
  - `第 11 个子代理排队:返回 id 且文案含排队中,前 10 个任一结束前不调用 runAgent,结束后才开始`(`DAO_MAX_PARALLEL_AGENTS` 默认 10)
  - `排队中的子代理被 cancel 后以 canceled 结算且从不调用 runAgent`
  - `子代理内(subagentDepth>=1)调用返回不支持嵌套`
  - 集成(`background_wait.integration.test.ts` 新增):`headless:派后台子代理后结束回合,结果作为 [后台任务数据] 注入并再答一轮后 finished() 才 resolve`
- [ ] **Step 2:** `npx vitest run src/tools/agent.test.ts` → FAIL
- [ ] **Step 3:** 重写 agent.ts(只保留异步路径:注册 → `void runAsyncAgentLifecycle(...)` → 返回文案),删 fork/摘要/前台转后台;按 Files 清理
- [ ] **Step 4:** `npx tsc --noEmit && npm test` → 全绿
- [ ] **Step 5:** commit `refactor(agent): Agent 工具一律后台,删除前台/fork/隔离/调用级覆盖/并行数组/周期摘要`

### Task 4: 删除子代理续跑、hooks 与多余定义字段

**Files:**
- Delete(含测试):`src/agent/resume_agent.ts`、`src/agent/resume_durable.test.ts`、`src/agent/agent_hooks.ts`
- Modify:`src/agent/agent_defs.ts`(`BaseAgentDef` 只留 `agentType, whenToUse, tools?, model?, source, filename?, baseDir?, getSystemPrompt`;删 `AgentHooks/HookCommand/AgentMcpServerSpec/PluginAgentDef`;`parseAgentDef` 只读 `name/description/tools/model`,其余 frontmatter 字段忽略)、`src/agent/bundled_agents.ts`(删 `PLAN_AGENT`、`VERIFY_AGENT`,`BUNDLED_AGENTS = [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT]`)、`src/agent/runAgent.ts`(删 hooks、agent 专属 MCP、skills 预加载、initialPrompt、criticalSystemReminder、effort、omitClaudeMd 分支——explore 是否拼项目指令改为按 `agentType==="explore"` 判断;删子代理转录写入 `recordSidechainMessage/writeAgentMetadata`)、`src/agent/agent_tools.ts`(删 `ONE_SHOT_AGENT_TYPES`、`CUSTOM_AGENT_DISALLOWED_TOOLS`)、`src/index.ts`(删 `ctx.resumeAgent`、`/recovery continue` 子代理分支与 `recoveryAgentAuthorization`;启动恢复时中断的子代理标 failed)、`src/agent/cleanup.ts`(`.dao/subagents` 清理保留,用于回收旧目录)、`src/prompt/system_prompt.ts`(子代理类型段只列 general-purpose/explore)

**Interfaces:**
- Produces:`AgentDef` 精简后的字段集(见上);`BUNDLED_AGENTS.map(a=>a.agentType)` = `["general-purpose","explore"]`。

- [ ] **Step 1: 写失败测试**
  - `agent_defs.test.ts`:`frontmatter 带 hooks/mcpServers/skills/effort 等已删字段时仍成功解析,只保留 name/description/tools/model`
  - `bundled_agents.test.ts`:`内置类型只有 general-purpose 与 explore`
  - `/recovery continue <子代理 id>` 返回"子代理不支持续跑"(或命令用法中不再出现 continue)
- [ ] **Step 2:** 对应 vitest → FAIL
- [ ] **Step 3:** 按 Files 删改;`grep -rnE "resumeAgent|AgentHooks|PluginAgentDef|VERIFY_AGENT|PLAN_AGENT|criticalSystemReminder|initialPrompt" src` 无残留
- [ ] **Step 4:** `npx tsc --noEmit && npm test` → 全绿;`wc -l` 统计 `src/agent/{agent_defs,agent_lifecycle,agent_tools,bundled_agents,runAgent,tasks}.ts src/tools/{agent,job_output,job_stop}.ts` 总行数记入 ledger
- [ ] **Step 5:** commit `refactor(agent): 删除子代理续跑、hooks、plan/verify 类型与多余定义字段`

### Task 5: 文档同步与评测对比

**Files:**
- Modify:`README.md`、`README.zh-CN.md`、`docs/architecture/overview.md`、`docs/architecture/agent-deck.md` 中子代理/后台工具的描述;`CHANGELOG.md` 新增条目(破坏性变更:删除的工具名列表)
- Create:`evals/bg-after.md`

- [ ] **Step 1:** 文档更新;`grep -rnE "TaskWait|TaskOutput|BashOutput|KillShell|MessageParent|fork: ?true|isolate" README*.md docs/architecture` 无残留
- [ ] **Step 2:** `EVAL_RUNS=1 EVAL_TIMEOUT_MS=300000 node evals/run.mjs bg-1-build-while-fix bg-2-parallel-research bg-3-chain bg-4-long-result`,然后 `node evals/bg-stats.mjs after bg-1-build-while-fix bg-2-parallel-research bg-3-chain bg-4-long-result`
- [ ] **Step 3:** 在 `evals/bg-after.md` 末尾补"对比基线"段:逐题对照 `evals/bg-baseline.md` 的通过率、等待类调用、Agent 调用、主/子请求,注明两次运行的实际模型(若不同,如实写明);每条结论带 run 路径证据
- [ ] **Step 4:** `npm test` 全绿
- [ ] **Step 5:** commit `docs: 同步子代理与后台工具精简;后台评测改造后对比`
