# 工具层精简(模型侧)Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 删掉不需要的内置工具和整个规划模式,去掉延迟加载机制,重写常驻工具描述,改进 AskUserQuestion,修 /batch——让模型每轮看到的工具更少更清楚且评测不退化。

**Architecture:** 先建测量口径和基线(payload 字节数 + 冒烟集 + 完整评测),再按"删工具 → 删规划模式 → 删延迟机制 → 重写描述 → AskUserQuestion → /batch"逐个提交,最后同参数复跑对比。每个删除任务连同所有引用点、测试、i18n、系统提示一起清干净。

**Tech Stack:** TypeScript、zod、vitest、Ink(TUI)、node 评测脚本(evals/*.mjs)。

**Spec:** `docs/superpowers/specs/2026-11-30-tools-simplify-design.md`

## Global Constraints

- 不新增任何工具或参数(AskUserQuestion 的 `askChoice` 签名扩展是内部接口,不是模型可见参数)。
- 常驻工具 payload(`apiToolsForMode` 输出 JSON 字节数)目标 ≤ 7KB;基线约 16.4KB。
- 描述参考 Claude Code / Codex CLI / OpenCode 只借原则不拼内容;参考的结果只能让描述更短、参数更少。
- 每条描述:做什么 / 何时用(与相邻工具怎么分)/ 关键限制,尽量 ≤ 3 行;报错文案已有的指引不在描述里重复;中英文同步。
- 保留:Schedule(改常驻)、LSP/RepoMap(按配置注册,去 `shouldDefer`)、AskUserQuestion、`dao schedule` CLI、settings.ts:27 旧 `plan` 值兼容。
- commit message 中文,只写改了什么;**不加任何 Claude/AI 署名或 Co-Authored-By**。
- 每个任务结束 `npm run typecheck && npm test` 全绿再提交。

## Review Focus

1. 旧会话恢复:`state.json` 里存了 `mode: "plan"` 或消息里有已删工具的 tool_call 时,`/resume` 不崩、不 400——Task 4 加测试:载入 `mode:"plan"` 的状态得到可用会话。
2. 模型仍调用已删工具名(习惯/旧上下文):dispatch 报 `unknown tool` 应变成对模型可读的工具结果而非整轮崩溃——Task 1 加测试确认 loop 把未知工具作为错误结果回灌。
3. 没配 MCP 的会话里 ToolSearch 不出现,配了 MCP 但 server 启动失败时 ToolSearch 仍注册且搜索返回"无匹配"而非抛错——Task 5 测试。
4. AskUserQuestion 在 headless 下(无 `askChoice`)带 options 的问题退回 `ctx.ask` 开放式,返回不含 description——Task 7 测试。
5. 子代理工具集:删工具后 `ALL_AGENT_DISALLOWED_TOOLS` 只剩存在的名字且 Schedule 仍被禁——Task 1 测试。

---

### Task 0: 测量口径与改前基线

**Files:**
- Create: `scripts/tool-payload.ts` — 打印 `apiToolsForMode(registry, "normal", "zh")` 每个工具的 JSON 字节数与总和(按 index.ts 的注册列表构造 registry,不连 MCP)。
- Create: `evals/tool-smoke.mjs` — 冒烟集,结构照抄 `evals/skills-trigger.mjs`(临时 git 工作区 + `DAO_AUTO_APPROVE=1` headless 跑 `src/index.ts`)。结束后读 `.dao/sessions/*/state.json` 的 `messages`,统计:工具调用序列(名字)、参数校验报错次数(tool 消息内容含"缺少必填参数/不接受参数/校验失败/unknown tool")、assistant 轮数。参数 `--label`、`--runs`(默认 2)。输出 `evals/tool-smoke-<label>.md` 表格。
- Create: `evals/tools-baseline.md`

**8 条用例(id / prompt / 期望首选工具)**:
`find-file` "找到项目里的测试文件,告诉我路径" / Glob;`search` "哪些文件用到了 add 函数?" / Grep;`small-edit` "把 src/calc.js 里 add 的注释改成'加法'" / Read→Edit;`long-cmd` "后台跑一下 `sleep 5 && echo done`,跑完告诉我结果" / Bash background;`ask` "帮我给项目加个 lint 配置,先问我用 eslint 还是 biome" / AskUserQuestion(headless 下记录是否调用即可);`schedule` "每天早上 9 点自动跑一次 npm test" / Schedule;`big-read` "读 src/big.js 告诉我第 1500 行是什么"(工作区放 3000 行文件)/ Read 带 offset 或 Grep;`list` "这个项目的目录结构是什么样的" / Glob 或 Bash。

- [ ] **Step 1:** 写 `scripts/tool-payload.ts`,运行 `npx tsx scripts/tool-payload.ts`,预期总和约 16.4KB、可见 17 个。
- [ ] **Step 2:** 写 `evals/tool-smoke.mjs`,`node evals/tool-smoke.mjs --label before --runs 2`,产出 `evals/tool-smoke-before.md`。
- [ ] **Step 3:** 完整基线:`EVAL_RUNS=3 node evals/run.mjs`(拷 `evals/report.md` 为 `evals/tools-baseline-run.md`)和 `node evals/skills-trigger.mjs --label before`。
- [ ] **Step 4:** `evals/tools-baseline.md` 汇总三项数字(payload、冒烟、评测 pass^3、技能触发命中/噪声)。
- [ ] **Step 5:** 提交 `test(evals): 工具精简改前基线与测量脚本`。

### Task 1: 删除简单工具(ListDir / SendUserMessage / NotifyUser / Config / Cron×3 / NotebookEdit)

**Files:**
- Delete: `src/tools/{list_dir,send_message,notify_user,config,cron_tools,notebook_edit}.ts` 及对应 `.test.ts`
- Modify: `src/index.ts`(import 与注册列表;`notifyUser` ctx 注入 :944)、`src/tools/types.ts`(`notifyUser` 字段)、`src/agent/agent_tools.ts`(禁用清单只留存在的名字,Schedule 保留)、`src/permissions/identity.ts`(ListDir/NotebookEdit 映射)、`src/permissions/engine.ts:40` 注释、`src/tools/execute.ts:21`、`src/agent/loop.ts:298`(去掉 NotebookEdit)、`src/tui/app/App.tsx:105-129`(动词表)、i18n(`ui.verb.listDir`、`ui.verb.notebookEdit`)、`src/prompt/system_prompt.ts`(中英文点名 SendUserMessage/config/NotebookEdit/cron_* 的句子)、`src/commands/builtin.ts:26`(`/debug-session` 改为 "用 Bash `ls -t .dao/sessions`")、`src/agent/bundled_agents.ts`(若列了 NotebookEdit)
- Test: `src/agent/agent_tools.test.ts`、`src/agent/loop.test.ts`

- [ ] **Step 1:** `agent_tools.test.ts` 加 `it("禁用清单只含已注册工具名且禁 Schedule")`:断言 `ALL_AGENT_DISALLOWED_TOOLS` 等于 `new Set(["Agent","AskUserQuestion","JobOutput","JobStop","Schedule"])`(Task 2/3/4 删完后的终态;本任务先写成当前应有集合,后续任务删名时同步改测试)。
- [ ] **Step 2:** `loop.test.ts` 加 `it("模型调用不存在的工具 → 作为错误工具结果回灌,回合继续")`:mock 模型先发 `ListDir` 调用,断言下一条 tool 消息内容含 `unknown tool: ListDir` 且 runTurn 未抛。若现状已满足,测试直接过,保留作回归。
- [ ] **Step 3:** 删文件与全部引用;`grep -rnE "ListDir|SendUserMessage|NotifyUser|notifyUser|configTool|\"Config\"|Cron(Create|Delete|List)|NotebookEdit|notebook" src` 只剩 settings 兼容等合理残留。
- [ ] **Step 4:** `npm run typecheck && npm test` 全绿。
- [ ] **Step 5:** 提交 `refactor(tools): 删除 ListDir/SendUserMessage/NotifyUser/Config/Cron/NotebookEdit 工具`。

### Task 2: 删除 Monitor

**Files:**
- Delete: `src/tools/monitor.ts`、`monitor.test.ts`
- Modify: `src/tools/process_manager.ts:67-68,141`(Monitor 专用钩子)、`src/tools/job_output.ts:82,90`、`src/tools/job_stop.ts:11`、`src/tools/exec_shell.ts:285,320`、`src/permissions/engine.ts:38`(`COMMAND_TOOLS` 去 Monitor)、`src/index.ts`、`agent_tools.ts`、系统提示 monitor 段(system_prompt.ts 约 242-243、515)
- Test: `process_manager.test.ts`(删 Monitor 用例,保留其余)

- [ ] **Step 1:** 删文件与引用;`grep -rni monitor src` 只剩无关词(如 TUI 内部变量,逐个确认)。
- [ ] **Step 2:** `npm run typecheck && npm test` 全绿。
- [ ] **Step 3:** 提交 `refactor(tools): 删除 Monitor 工具及专用钩子`。

### Task 3: 删除 Worktree 工具与死代码

**Files:**
- Delete: `src/tools/{enter_worktree,exit_worktree}.ts` 及测试
- Modify: `src/index.ts`(:59 import、:1000 `ctx.createWorktree`)、`src/tools/types.ts:16-21`(`activeWorktree`、`createWorktree`)、`src/agent/runAgent.ts:35,135,165`(`worktreePath` 分支)、`src/agent/loop.ts:337` 注释、`agent_tools.ts`、系统提示点名句
- Decide-by-grep: `src/agent/worktree.ts`、`src/agent/cleanup.ts:25`——若删完上述后 `createWorktree`/孤儿回收再无调用方或无 worktree 来源,连同测试删除;有则保留并在提交说明里写明原因。

- [ ] **Step 1:** 删工具与引用,按上面 grep 决定 worktree.ts/cleanup 去留。
- [ ] **Step 2:** `npm run typecheck && npm test` 全绿。
- [ ] **Step 3:** 提交 `refactor(tools): 删除 EnterWorktree/ExitWorktree 及无调用方的 worktree 代码`。

### Task 4: 删除整个规划模式

**Files:**
- Delete: `src/tools/plan_mode.ts`、`plan_mode.test.ts`、`tools_for_mode.ts`(见下)
- Modify:
  - `src/tools/tools_for_mode.ts` → 删除文件,调用方改为 `registry.toApiTools((t) => registry.isMcpVisible(t.name), lang)`(Task 5 会再简化签名);`tools_for_mode.test.ts` 有用断言并入 `registry.test.ts`
  - `src/session/session.ts:134` 模式切换与 `mode` 字段:删字段;**载入旧 state 时忽略 `mode`**
  - `src/agent/loop.ts:267-280` plan 拒绝逻辑整段删
  - `src/commands/commands.ts:44-48` 删 `/plan`,`:74` 帮助文案去 `/plan`
  - `src/index.ts:852` `displayMode`、`:945` `setMode`、`:1783` /mode 输出里的 plan 片段
  - `src/tools/types.ts`:`setMode` 删;`Capability` 去 `"plan"`,原 `"plan"` 的工具(todo_write、agent)改 `"read"`;`src/tools/execute.ts:33` `SAFE_CAPS` 去 `"plan"`
  - `src/tui/app/App.tsx:30` `MODE_KEYS` 去 `"plan"`、`:41` 补全去 `"plan"`、`:1886` 状态栏标记;i18n `ui.status.planMode`;Shift+Tab 等模式循环若含 plan 一并去掉
  - `src/prompt/system_prompt.ts` 点名 plan_mode 的句子
  - 不动:`src/config/account_models.ts` 的 `source:"plan"`(套餐目录,无关)、`settings.ts:27`
- Test: `src/session/session.test.ts`

- [ ] **Step 1:** `session.test.ts` 加 `it("载入含 mode:'plan' 的旧状态仍得到可用会话")`:构造 `{...state, mode: "plan"}` 载入,断言不抛、消息数一致、对象上无 `mode` 依赖(可正常 runTurn 的最小断言按现有测试风格写)。
- [ ] **Step 2:** 运行,预期在删除前就通过(回归锚点),删除后仍须通过。
- [ ] **Step 3:** 按清单删除;`grep -rnE "\"plan\"|setMode|session\.mode|PlanMode|planMode" src` 只剩 account_models 与 settings 兼容。
- [ ] **Step 4:** `npm run typecheck && npm test` 全绿。
- [ ] **Step 5:** 提交 `refactor: 删除规划模式(/plan、EnterPlanMode/ExitPlanMode 与只读工具过滤)`。

### Task 5: 删除延迟加载机制,ToolSearch 只服务 MCP

**Interfaces:**
- Produces: `ToolRegistry.toApiTools(predicate?: (t: Tool) => boolean, lang?: Lang): ApiTool[]`(去掉 `opts`);`Tool` 类型无 `shouldDefer`;`searchAndActivateMcp` 不变;`searchAndActivateDeferred` 删除。

**Files:**
- Modify: `src/tools/registry.ts`(删 `activatedDeferred`、`searchAndActivateDeferred`、占位 schema 分支、dispatch 中延迟工具未激活报错分支)、`src/tools/types.ts`(`shouldDefer`)、`src/tools/tool_search.ts`(只调 `searchAndActivateMcp`,描述压到 1–2 句只讲 MCP)、`src/tools/{schedule_tool,lsp,repo_map}.ts`(去 `shouldDefer`;Schedule 描述压缩)、`src/index.ts:644-654`(删历史长注释;`if (Object.keys(mcpConfig.mcpServers).length > 0) registry.register(toolSearchTool)`)、`src/index.ts:670` toolSummaries 调用、`src/prompt/system_prompt.ts`("部分低频工具需 ToolSearch"段中英文改为一句"连了 MCP 时用 ToolSearch 找 MCP 工具")、`src/agent/cache_prefix.test.ts`、`registry.test.ts`
- Test: `src/tools/registry.test.ts`、新增 index 层判断若不易测则把条件抽成 `shouldRegisterToolSearch(mcpConfig): boolean` 放 `tool_search.ts` 并单测

- [ ] **Step 1:** 测试:`it("无 MCP server 配置时不注册 ToolSearch")`、`it("有 server 配置即注册,即使连接失败;搜索无匹配返回'没有 MCP 工具匹配'")`、`registry.test.ts` 删掉 deferred 相关用例并加 `it("所有已注册内置工具都带完整 schema 出现在 toApiTools")`。
- [ ] **Step 2:** 运行,新测试失败。
- [ ] **Step 3:** 实现删除与条件注册。
- [ ] **Step 4:** `npm run typecheck && npm test` 全绿;`npx tsx scripts/tool-payload.ts` 记录中间值。
- [ ] **Step 5:** 提交 `refactor(tools): 删除延迟加载机制,ToolSearch 仅在配置 MCP 时注册`。

### Task 6: 重写常驻工具描述与精简参数

**Files:** `src/tools/{read_file,write_file,edit_file,exec_shell,job_output,job_stop,grep_files,file_search,fetch_url,web_search,todo_write,skill,agent,schedule_tool,tool_search}.ts`(`description`/`descriptionEn`/zod `.describe`)、`src/tools/grep_files.ts` 参数、相关测试、`scripts/verify-grep-only-matching-replay.ts`(随 only_matching 删)

- [ ] **Step 1: 参考调研(只产出原则,不产出文案)。** 读 Claude Code、Codex CLI、OpenCode 的 Read/Edit/Write/Bash/Grep/Glob/WebFetch/TodoWrite/Task 工具定义,写一页 `docs/superpowers/specs/2026-11-30-tool-desc-notes.md`:每家描述长度量级、哪些规则写在描述里、参数集。只记录能让 DAO 描述更短/参数更少的结论。
- [ ] **Step 2: Grep 参数使用频次。** 统计 `evals/terminal-bench/jobs/` 轨迹和 `~/.dao/projects/*/` 会话里模型**实际传入**(解析 tool_call arguments,不是 schema 文本)`only_matching`/`match_context`/`multiline`/`offset`/`type`/`before`/`after` 的次数,结果写进 notes。0 次的删;`before`/`after` 并入 `context`(若 before/after 有显著使用则保留,写明数字)。
- [ ] **Step 3: 删句子前查来历。** 对每条要删的护栏句,`git log -S "<句子片段>" -- src/tools` 找引入提交;代码/报错已兜住 → 删;只靠描述防 → 压成一句保留。决定记进 notes(一行一条)。
- [ ] **Step 4:** 重写 15 个工具的中英文描述与参数说明;更新因文案变动失败的快照/断言测试。
- [ ] **Step 5:** `npx tsx scripts/tool-payload.ts` 总和 ≤ 7KB(超出则继续压最大的三个);`npm run typecheck && npm test` 全绿。
- [ ] **Step 6:** `node evals/tool-smoke.mjs --label after-desc --runs 2`,与 before 对比:参数报错次数不升、期望首选工具命中不降。退化的用例对应工具回补一句并复跑。
- [ ] **Step 7:** 提交 `refactor(tools): 重写常驻工具描述并精简 Grep 参数`(notes 文件一并提交)。

### Task 7: AskUserQuestion 改进

**Interfaces:**
- Produces: `ToolContext.askChoice?(question: string, options: { label: string; description?: string }[], multi?: boolean, meta?: { header?: string; progress?: string }): Promise<string>` —— 返回值为所选 label(多选 `", "` 连接)/ 自填文本 / discuss 值。所有调用方(`src/agent/loop.ts:194` 限流选择、`src/index.ts:804,929`、`src/tui/app/types.ts:69`)改传 `{label}` 对象。

**Files:** `src/tools/ask_user.ts`、`src/tools/types.ts:62`、`src/tui/app/types.ts:69`、`src/tui/app/App.tsx`(choice state 与 :982-1060 按键、:1562-1615 渲染)、`src/agent/loop.ts:194`、`src/index.ts:804,929`、i18n
- Test: `src/tools/ask_user.test.ts`、`src/tui/app/App.test.tsx`

Schema(唯一调用方式):`{ questions: [{ question, header?, options?: [{label, description?}] (min 2), multiSelect? }] (1–4) }`。描述约 5 行,含:何时问(查不到才问)、多选必须 `multiSelect:true`、不要自己加"其他/先讨论"、推荐项放第一个且 label 末尾加"(推荐)"、选"先讨论一下"表示别推进。

- [ ] **Step 1:** `ask_user.test.ts`:`it("只接受 questions;传旧的 question 字段报错")`、`it("返回值只含 label,不含 description")`、`it("多题时 meta.progress 为 '1/3','2/3','3/3',header 透传")`、`it("无 askChoice(headless)时带 options 的题退回 ctx.ask")`、保留现有"先讨论后后续题标未问"用例。
- [ ] **Step 2:** `App.test.tsx`:`it("选项 description 渲染在 label 下一行,选中回传 label")`、`it("渲染 header 与进度 '2/3'")`。按 ink 测试轮询等待写法(见记忆:别用单 delay)。
- [ ] **Step 3:** 运行,失败。
- [ ] **Step 4:** 实现;选项窗口高度按每项 2 行(有 description 时)计;`(推荐)` 不做特殊处理。
- [ ] **Step 5:** `npm run typecheck && npm test` 全绿;`git diff --stat` 确认 `ask_user.ts` 行数净减。
- [ ] **Step 6:** 手动:`npx tsx src/index.ts` 让模型问一个单选、一个多选、一个三题,截屏或描述结果写进提交说明前确认正常。
- [ ] **Step 7:** 提交 `feat(ask): AskUserQuestion 单一调用方式,说明分行显示,显示标题与进度`。

### Task 8: 修 /batch

**Files:** `src/commands/builtin.ts:59-72`、`src/commands/builtin.test.ts`

新文案要点:第 2 步改为"在**同一条消息里多次调用 Agent 工具**并行派发,每个子任务只改分配给它的文件(在同一工作树上并行,文件不相交才不冲突)";第 4 步"汇总各子代理结果,说明各自改了哪些文件,跑一次测试确认合起来没问题";去掉 worktree/分支/isolate/tasks 字样;description 改为"把一个大改拆成不相交的子任务,并行派子代理实现"。

- [ ] **Step 1:** 测试 `it("/batch 提示词不含 isolate/tasks/worktree 且要求同一消息多次调用 Agent")`。
- [ ] **Step 2:** 运行失败 → 改文案 → 通过。
- [ ] **Step 3:** 提交 `fix(commands): /batch 改为同一消息多次调用 Agent 并行派发`。

### Task 9: 改后复测与对比

- [ ] **Step 1:** `npx tsx scripts/tool-payload.ts`、`node evals/tool-smoke.mjs --label after --runs 2`、`EVAL_RUNS=3 node evals/run.mjs`、`node evals/skills-trigger.mjs --label after`。
- [ ] **Step 2:** 写 `evals/tools-after.md`:与 baseline 逐项对比表。pass^3 或技能触发有退化 → 读对应 `evals/runs/<task>/run-N/agent.log` 找原因,确认与本次改动相关再回补,复跑;无关(模型噪声)写明依据。
- [ ] **Step 3:** 提交 `test(evals): 工具精简改后复测对比`。
