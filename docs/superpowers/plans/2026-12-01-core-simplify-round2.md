# 核心模块精简第二轮 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把第一轮(agent/tools/prompt/skills/mcp/permissions/memory)没覆盖到的部分收拾干净:删除为跑分加的运行时门槛和默认关闭的旁路模块,把 index.ts 与 App.tsx 两个巨型文件拆开,并把会话持久化从 SQLite 预写日志降为单份 JSON 快照。

**Architecture:** 分 5 个阶段,每阶段一个分支、单独合并、单独全绿。先删(阶段 1、2),让要拆的文件先变小,再拆(阶段 3、4),最后动持久化(阶段 5,依赖阶段 3(Task 8)拆出来的装配函数)。拆分阶段只搬代码不改行为,用现有测试锁行为。

**Tech Stack:** TypeScript、Node/Bun、Ink 7 + React 19、vitest。

**Spec:** 本文"设计决策"一节即 spec(第一轮各模块的设计在 `docs/superpowers/specs/2026-11-*` 下)。

## Global Constraints

- 方向:先好用后差异化;判断标准是真实使用顺不顺,不是 terminal-bench 分数。
- 每阶段结束:`npm run typecheck` 与 `npm test` 全绿;不全绿不合并。
- commit message 只写改了什么,不写参考来源,不加任何 AI 署名尾注。
- 测试规模匹配改动:删除类阶段用现有测试 + 一次 headless 冒烟;不跑全量评测。
- `evals/` 依赖的会话产物保持不变:`state.json`、`cache.jsonl`、`events.jsonl`、`tool-trace.jsonl`、`perm-trace.jsonl`、`skill-trace.jsonl`(`evals/run.mjs`、`skills-trigger.mjs`、`bg-stats.mjs`、`terminal-bench/collect_results*.py` 在读)。
- 用户可见文案走 i18n(`src/i18n/messages/{zh,en}.ts`),不新增硬编码中文串。
- 每阶段在 CHANGELOG 的 Unreleased 段记一条。

## 设计决策

| 模块 | 决定 | 理由 |
|---|---|---|
| headless 首步必须 TodoWrite 的硬拦截(含崩溃后重新武装) | 删 | 为 gpt2-codegolf 加;真实使用里 `dao "改个错字"` 第一批调用会被整批拒绝 |
| Write→Write 未运行拦截 `pendingUnverifiedWrites` | 删 | 为 write-compressor 加 |
| Bash 前自动备份数据库文件 `.dao-backup` | 删 | 为 db-wal-recovery 加;会在用户目录里静默复制数据库 |
| `python3 -c` 连用提醒 + 小文件拦截 | 删 | 为分析自家日志的一次会话加 |
| apt/dpkg 中断后自动 `dpkg --configure -a` | 删恢复逻辑;`PKG_MGR_TIMEOUT_RE` 若还被超时判定使用则保留 | 只在 Linux 容器里有意义 |
| `src/repomap/` + `tools/repo_map.ts` | 删,连同 `web-tree-sitter`、`tree-sitter-wasms` 依赖 | 默认关闭,约 700 行 + 两个重依赖 |
| `src/obs/`(Laminar,`--obs`) | 删 | 只在开发者调试时用,缓存审计已覆盖需要的证据 |
| `env_snapshot.ts` 异步工具链探测 + 补投递队列 | 删;系统提示保留同步的平台/cwd/日期/git 分支 | 启动后晚到的 system 消息,为跑分减少早期回合而加 |
| lsp / hooks / plugins / schedule | 不动 | 小、自包含、默认不启用或与 CC 对齐 |
| 非 TTY 的 readline REPL(`repl.ts`) | 删;非 TTY 且无参数时读完整个 stdin 当一次性提示 | 三条运行路径收成两条(一次性 / Ink) |
| 两套斜杠命令分发(`commands.ts` 的 `dispatchCommand` + index.ts 内联 `runCommand`) | 合成一个表驱动分发器,`/help` 由表生成 | 现在 `/help` 文案是手写长串,和真实命令不同步 |
| App.tsx 七个手写选择器 | 换成一个通用 `usePicker` + `PickerList` | 每个选择器各写一份 ↑↓/Esc/数字键处理 |
| 会话持久化(SQLite `session.db` + 工具预写日志 + owner epoch + `/recovery`) | 降为 `state.json` 单份快照 + `background.json`;删 `better-sqlite3` | 现在每会话同时写 SQLite 和 state.json 两份;逐工具的"恰好一次"保证对 CLI 过重 |
| 常驻服务(`dao -c` 后按原 id 停止) | 保留功能,改用 manifest + pid + 启动时间校验 | 0.5.17 刚做的功能,用户在用 |

**阶段 5 是唯一会丢掉现有保证的改动**:崩溃后恢复不再能区分"工具没执行"和"执行了但结果没记下",统一标成"结果未知,先核实"。这一项需要你点头再开工。

## Review Focus

1. **一次性 headless 运行第一批就调非 TodoWrite 工具**:应直接执行。测试放Task 1。
2. **管道输入 `echo "解释 README" | dao`**:应作为一次性提示跑完退出,而不是进 REPL 或空跑。测试放Task 8。
3. **未知斜杠命令和以 `/` 开头的路径**(`/Users/x/a.png`):前者提示未知命令,后者当普通文本。测试放Task 7。
4. **旧会话续写**:阶段 5 之前创建、只有 `session.db` 的会话执行 `dao -c <id>`,应能从 `state.json` 续上;state.json 缺失时给出明确提示,不能崩。测试放Task 11。
5. **选择器在 0 项 / 超过 10 项时**:0 项显示空态并可 Esc 退出;超过 10 项时滚动且数字键只作用于可见项。测试放Task 9。

---

## 阶段 0:基线

- [ ] 记录基线:`npm run typecheck && npm test 2>&1 | tail -5`,以及 `find src -name '*.ts*' ! -name '*.test.*' | xargs wc -l | tail -1`(当前 19291 行),写进本文末尾的"结果"一节。

## 阶段 1:删除跑分专用运行时门槛(分支 `refactor/drop-bench-gates`)

### Task 1:删 TodoWrite 首步硬拦截

**Files:**
- Modify: `src/tools/types.ts`(删 `todoWriteRequired` 字段与注释)
- Modify: `src/tools/execute.ts:128-140`(删 `-1.` 段)
- Modify: `src/tools/exec_shell.ts`(删 `CRASH_SIGNATURES`、`CRASH_EXIT_CODES`、`matchesCrashSignature` 及调用处)
- Modify: `src/index.ts:897`、`src/index.ts:975`
- Modify: `src/prompt/system_prompt.ts:452`、`:465`(删"第一步必须先调用 TodoWrite……运行时强制"两句,中英各一)
- Test: `src/tools/execute.test.ts`

- [ ] **Step 1:写测试** `headless 会话第一批不含 TodoWrite 也照常执行`:构造 `ctx.headless = true`、一批只含 `Read` 的调用,断言结果不含 `[操作被拒绝]` 且 Read 被派发。
- [ ] **Step 2:** `npx vitest run src/tools/execute.test.ts`,预期 FAIL(当前被拒)。
- [ ] **Step 3:** 按 Files 删除;同步删掉断言旧拦截行为的测试用例(`grep -rn todoWriteRequired src` 应为空)。
- [ ] **Step 4:** `npm run typecheck && npx vitest run src/tools src/prompt`,预期 PASS。
- [ ] **Step 5:** commit `refactor(tools): 删除 headless 首步必须 TodoWrite 的硬拦截`

### Task 2:删其余四类单题规则

**Files:**
- Modify: `src/tools/types.ts`(删 `pendingUnverifiedWrites`)、`src/tools/write_file.ts`(删对应拦截)
- Modify: `src/tools/exec_shell.ts`(删 `PYTHON_INLINE_RE`、`FILE_PATH_RE`、`SMALL_FILE_BYTES`、`findSmallReferencedFile`、`pythonInlineStreak`;删 `DB_*`、`findUnbackedDbFiles`、`backupDbFilesBeforeExec`、`cleanupDbBackups`;删 dpkg 恢复段)
- Modify: `src/tools/process_manager.ts`(删 `attemptDpkgRecovery` 及调用)
- Modify: `src/tools/pkg_mgr_pattern.ts`:删除后若无引用则删文件
- Modify: `src/index.ts`(删 3 处 `cleanupDbBackups`)

- [ ] **Step 1:写测试** `Write 连续两次整篇写同一文件不被拒`、`Bash 执行 sqlite 命令前不生成 .dao-backup`。
- [ ] **Step 2:** 跑这两个测试,预期 FAIL。
- [ ] **Step 3:** 按 Files 删除,同步删旧行为的测试。`grep -rnE "dao-backup|pythonInline|pendingUnverified|dpkg --configure" src` 应为空。
- [ ] **Step 4:** `npm run typecheck && npm test`,预期全绿。
- [ ] **Step 5:** headless 冒烟:`node dist/index.js "读一下 package.json 告诉我版本号"`(先 `npm run build`),预期正常给出版本号。
- [ ] **Step 6:** commit `refactor(tools): 删除写后未运行拦截、数据库自动备份、python -c 提醒与 dpkg 自动恢复`

## 阶段 2:删除默认关闭的旁路模块(分支 `refactor/drop-sidecars`)

### Task 3:删 repomap

**Files:** Delete `src/repomap/`、`src/tools/repo_map.ts`、`src/tools/repo_map.test.ts`;Modify `src/index.ts:644-646, 765-777`(注册与后台构建)、`package.json`(删 `web-tree-sitter`、`tree-sitter-wasms`)、README 中 `DAO_REPO_MAP_TOKENS` 相关描述。

- [ ] `grep -rn "repomap\|repo_map\|REPO_MAP" src README* docs/*.md` 只剩 CHANGELOG 历史条目。
- [ ] `npm install && npm run typecheck && npm test` 全绿。
- [ ] commit `refactor: 删除默认关闭的代码库地图及 tree-sitter 依赖`

### Task 4:删 obs

**Files:** Delete `src/obs/`;Modify `src/index.ts:5,30,146-161`(`initObs`、三个 `wrap*` 遮蔽、`setObsSession`、`setObsMeta`、`obsStatus`、`flushObs`)、`src/cli_help.ts`(删 `--obs`)、`src/cli_help.test.ts`。

- [ ] `dao --obs x` 应按未知参数报错退出(加一条到 `cli_help.test.ts`)。
- [ ] typecheck + test 全绿;commit `refactor: 删除 Laminar 观测旁路(--obs)`

### Task 5:收缩环境探测

**Files:** Delete `src/env_snapshot.ts`、`src/env_snapshot.test.ts`;Modify `src/index.ts`(`envSnapshotPromise`、`envNoticeQueue`)、`src/agent/loop.ts`(`drainEnvNotices`)、`src/prompt/system_prompt.ts`(Environment 段只保留同步字段:平台、cwd、日期、是否 git 仓库与当前分支)。

- [ ] 测试 `系统提示 Environment 段含平台与 git 分支,不含工具链版本`(`src/prompt/system_prompt.test.ts`)。
- [ ] typecheck + test 全绿;commit `refactor: 删除启动时的工具链探测与补投递队列`

## 阶段 3:拆分 index.ts(分支 `refactor/index-split`)

目标:`src/index.ts` 只剩组合根(≤ 300 行):解析参数 → 子命令 → 凭证/信任 → `buildRuntime` → `runHeadless` 或 `runInteractive`。除 Task 7、Task 8 的两处明确改动外,只搬代码不改行为。

**文件结构:**

| 新文件 | 职责 | 来自 index.ts |
|---|---|---|
| `src/cli/args.ts` | `parseCliArgs(raw: string[]): CliOptions`,纯函数 | 163-287 |
| `src/cli/subcommands.ts` | `runSubcommand(raw: string[]): Promise<boolean>`(help/version/trust/schedule/plugin/skill add;已处理返回 true) | 163-226 |
| `src/cli/accounts.ts` | `createAccountOps(deps): AccountOps`(list/switch/remove/add/listModels/modelCommand) | 467-610 |
| `src/cli/runtime.ts` | `buildRuntime(opts: CliOptions, cred: ResolvedCredential): Promise<Runtime>`:registry、MCP/LSP/技能/子代理/hooks、ctx、审计 sink、`bindStore`、压缩、`runMainTurn` | 611-1175 |
| `src/commands/slash.ts` | `createSlashCommands(rt: Runtime, ui?: SlashUi): SlashCommands`,表驱动 | 1343-1807 + `commands/commands.ts` |
| `src/cli/headless.ts` | `runHeadless(rt: Runtime, prompt: string): Promise<void>` | 1181-1225 |
| `src/cli/interactive.ts` | `runInteractive(rt: Runtime, welcome: WelcomeBundle): Promise<void>` | 1226-1870 |

**Interfaces(各任务共用):**
- `interface CliOptions { prompt: string; continue: boolean; resumeId?: string; yolo: boolean; verbose: boolean; noMemory: boolean; noSkills: boolean; noBuiltinSkills: boolean; noMcp: boolean; noProjectInstructions: boolean; noWeb: boolean; noHooks: boolean; apiKey?: string; provider?: Provider; model?: string; perms: CliPermArgs; longTask: boolean }`
- `interface SlashCommand { name: string; aliases?: string[]; help: MessageKey; pauses?: boolean; run(args: string, line: string): Promise<CommandResult> }`
- `interface SlashCommands { dispatch(line: string): Promise<CommandResult>; list(): SlashCommand[] }`
- `Runtime` 暴露 `session`、`ctx`、`registry`、`backgroundRuntime`、`taskManager`、`processManager`、`hooks`、`runMainTurn`、`compactSession`、`bindStore(store)`、`accounts: AccountOps`、`skills`(list/setEnabled/refresh)、`customCommands`,字段名沿用 index.ts 现有变量名。

### Task 6:抽出参数解析与子命令

- [ ] **Step 1:** `src/cli/args.test.ts`:`--eval` 展开为五个 no-* 开关;`-c <id>` 的 id 不进 prompt;`--api-key k --provider deepseek hi` 的 prompt 为 `hi`;拼错的 `--hlep` 抛错。
- [ ] **Step 2:** 实现 `parseCliArgs` 与 `runSubcommand`,index.ts 改为调用。
- [ ] **Step 3:** typecheck + test 全绿;`dao --help`、`dao --version`、`dao plugin list` 手动跑一遍输出与改前一致。commit `refactor(cli): 参数解析与操作员子命令移出 index.ts`

### Task 7:统一斜杠命令分发

- [ ] **Step 1:** `src/commands/slash.test.ts`:`/Users/x/a.png` 返回 `handled:false`;`/nosuch` 返回未知命令提示;`/yolo` 与 `/bypass` 等价;`/help` 输出包含 `list()` 里每个命令名(由表生成,不再手写)。
- [ ] **Step 2:** 把 index.ts `runCommand` 的 30 个分支和 `commands.ts` 的 clear/compact/cost/lang/help/exit 搬进同一张表;内置 prompt 命令、自定义命令、技能 `/slug` 作为表外兜底,顺序保持现状。`commands/scheduling.ts` 的 `commandNeedsPause` 改读 `SlashCommand.pauses`。删 `commands/commands.ts`。
- [ ] **Step 3:** App.tsx 的 `COMMAND_META`/斜杠补全改用 `list()`。
- [ ] **Step 4:** typecheck + test 全绿;commit `refactor(commands): 斜杠命令合并为单一表驱动分发,/help 由命令表生成`

### Task 8:装配与两条运行路径

- [ ] **Step 1:** 测试 `非 TTY 且无参数时 stdin 全文作为一次性提示`(`src/cli/headless.test.ts`,stub stdin 与 `runMainTurn`)。
- [ ] **Step 2:** 抽出 `createAccountOps`、`buildRuntime`、`runHeadless`、`runInteractive`;删 `src/repl.ts`、`src/repl.test.ts` 和 index.ts 末尾的 readline 路径。
- [ ] **Step 3:** `wc -l src/index.ts` ≤ 300;typecheck + test 全绿。
- [ ] **Step 4:** 冒烟:一次性提示、`echo "版本号是多少" | dao`、交互启动后 `/help`、`/model`、`/exit`、`dao -c` 续写。
- [ ] **Step 5:** commit `refactor(cli): index.ts 拆为组合根,装配与运行路径分文件;删除非 TTY readline REPL`

## 阶段 4:拆分 App.tsx(分支 `refactor/app-split`)

目标:App.tsx ≤ 700 行。`App.test.tsx` 不改断言,只允许改为轮询等待(见 ink 异步 flake 经验)。

### Task 9:通用选择器

**Files:** Create `src/tui/app/picker.tsx`;Modify `App.tsx`(account/skill/model/provider/gwModel/resume/jump 七个状态与 `useInput` 里对应分支 849-980、1151-)。

- **Produces:** `usePicker<T>(): { open(items: PickerItem<T>[], opts: PickerOpts<T>): Promise<T | null>; state; handleKey(ch: string, key: Key): boolean }`,`PickerOpts` 含 `title`、`extraRows?`(如账户的"添加/删除")、`onKey?(ch, key, current)`(给 skill 的空格切换、account 的删除模式)。`<PickerList state bg />` 负责渲染、可见窗口(10 项)、数字键。
- [ ] **Step 1:** `picker.test.tsx`:↑↓ 边界钳制、Esc resolve null、数字键选可见项、0 项空态可 Esc、15 项滚动。
- [ ] **Step 2:** 实现;七个选择器逐个迁移,每迁一个跑一次 `npx vitest run src/tui`。
- [ ] **Step 3:** commit `refactor(tui): 七个选择器合并为通用 usePicker`

### Task 10:拆出渲染组件与输入处理

**Files:** Create `src/tui/app/Row.tsx`(`Row`、`ModelRows`、`lastExpandableFull`、`hl`、`TODO_ICON`)、`StatusBar.tsx`、`choice.ts`(askChoice 的选项去重 `KNOWN_VARIANTS` 与构造)、`editor.ts`(输入框按键:光标、历史、补全、粘贴展开 `expandPastes`/`pastePreview`)。

- [ ] 纯搬移;`wc -l src/tui/app/App.tsx` ≤ 700;typecheck + test 全绿。
- [ ] 手动起一次交互,过一遍:审批弹窗、AskUserQuestion 单选/多选、`/account`、`/skills`、`/model`、`/resume`、Ctrl+O 展开。
- [ ] commit `refactor(tui): App.tsx 拆出行渲染、状态栏、选项构造与输入编辑`

## 阶段 5:会话持久化降级(分支 `refactor/session-persist`,开工前需确认)

**删除:** `src/session/durable_store.ts`、`sqlite.ts`、`durable_file.ts` 中只服务 SQLite 的部分、`recovery.ts` 的工具日志查询与 `/recovery` 命令、`execute.ts` 里的 `beforeTool`/`afterTool` 与 PreToolUse 结果缓存、`managed_shell.ts` 的 grant/cancel epoch 文件协议;`package.json` 删 `better-sqlite3`、`@types/better-sqlite3`。
**保留:** `state.json`(原子写)、`events.jsonl` 与各 trace;`process_identity.ts`(pid + 启动时间,防 pid 复用);`shell_runner.ts` 与常驻服务功能。
**新增:** 会话目录 `background.json`:`{ tasks: ExecutionSnapshot[]; services: { taskId: string; pid: number; identity: ProcessIdentity; manifest: string }[] }`。

### Task 11:续写只依赖 state.json

- [ ] **Step 1:** 测试:`续写时未闭合的 tool_call 补一条"结果未知,先核实"`;`只有 session.db 没有 state.json 的旧会话,-c 给出无法续写提示且不崩`;`state.json 写入中断(残留 .tmp)时读到上一份完整快照`。
- [ ] **Step 2:** `createSessionStore` 去掉 `durable` 选项;`repairToolPairs(messages)` 去掉 store 参数;`log.ts` 的 `loadState/findResumable` 只读 state.json。
- [ ] **Step 3:** typecheck + test 全绿;commit `refactor(session): 续写只依赖 state.json,删除逐工具预写日志与 /recovery`

### Task 12:后台任务与常驻服务改用 background.json

- [ ] **Step 1:** 测试:`常驻服务在 dao 退出后存活,dao -c 后 JobStop 能按原 id 停止`;`pid 已被别的进程复用时不误杀`(identity 不匹配)。沿用 `background_wait.integration.test.ts` 的辅助函数。
- [ ] **Step 2:** `BackgroundRuntime.bind` 与 `processManager.bindStore` 改接 `background.json` 读写;`ManagedShell` 停止改为校验 identity 后发信号。删 `sqlite.ts`、`durable_store.ts` 及依赖。
- [ ] **Step 3:** `npm install && npm run typecheck && npm test` 全绿;`ls .dao/sessions/<新会话>` 不再出现 `session.db*`。
- [ ] **Step 4:** 端到端:起一个 `service=true` 的 `python3 -m http.server`,退出 dao,`dao -c` 后让模型停掉它,`lsof -i` 确认端口释放。
- [ ] **Step 5:** commit `refactor(session): 后台任务与常驻服务改用 background.json,移除 SQLite`

## 收尾

- [ ] 每阶段合并后切一个补丁版本(按 DAO 发版流程),阶段 5 单独切次版本(持久化格式变了)。
- [ ] 在本文末尾"结果"一节填写:每阶段前后的源码行数、删掉的依赖、冒烟结果。

## 结果

**阶段 1(跑分专用门槛)**:删掉 headless 首步 TodoWrite 硬拦截(f56777e,附带清理 executeBatch 失效的 runnable 过滤 100df48);删掉写后未运行拦截、数据库自动备份、`python -c` 提醒与 dpkg 自动恢复(c4a5c87)。

**阶段 2(旁路模块)**:删 repomap 与 tree-sitter 依赖(42e913d);删 Laminar 观测旁路 `--obs`,连带不再自动加载工作区 `.env`(d62c13e);删启动时工具链探测与补投递队列(c0d08bd);环境段去掉日期,固定前缀不含日期(4b29ce9)。

**阶段 3(拆 index.ts)**:参数解析与操作员子命令移到 `src/cli/args.ts`、`subcommands.ts`(85e0f6a);斜杠命令合并为 `src/commands/slash.ts` 单一命令表,/help 由命令表生成(887bf82);index.ts 变成组合根,装配 `runtime.ts`、`headless.ts`、`interactive.ts` 分文件,删除非 TTY readline REPL(dab8848)。

**阶段 4(拆 App.tsx)**:七个选择器合并为通用 `usePicker`(3cef487);选择器编号按可见窗口渲染,与数字键一致(ed0cd72);App.tsx 拆出行渲染、状态栏、选项构造与输入编辑(f005cf4)。

**阶段 5(会话持久化降级)**:续写只依赖 state.json,删逐工具预写日志与 `/recovery`(45253fe);结果未知或已中断的后台运行不再挡自动唤醒(68cc617);后台任务与常驻服务改用 background.json + owner.lock,移除 SQLite(93656fd);会话锁与停止后台任务的边界修复(13eabbd)。

**整支终审修复**:SIGINT/SIGTERM 先同步落 paused 再退出(新增 `src/cli/interrupt.ts`);`dao > log` 等待 stdin 时给 stderr 提示;删 /theme /loop 不可达桩、`looksFailed` 去导出;删除已无法运行的 `scripts/verify-recovery-entrypoints.mjs`;DAO.md / README / docs/harness 对齐新结构;CHANGELOG [Unreleased] 补全。

**数字**

| 项 | 基线 | 结束 |
|---|---|---|
| src 非测试代码行数 | 19330 | 17923(-1407) |
| vitest 文件 / 用例 | 148 / 1404 | 142 / 1278 |

用例减少来自删除机制的专属测试(TodoWrite 拦截、repomap、obs、环境探测、SQLite/预写日志、/recovery 等)。

**移除依赖**:`better-sqlite3`、`@types/better-sqlite3`、`web-tree-sitter`、`tree-sitter-wasms`、`@lmnr-ai/lmnr`。

**冒烟**:控制方在 93656fd 做 pty 冒烟通过:`/help`、`/status`、一次真实回合、退出时的续写提示、交互式 `dao -c <id>`;Task 12 端到端:`http.server` 常驻服务在续写后可按原 id 停止,通过。终审修复后 `npm run typecheck && npm test`(142 文件 / 1278 用例)与 `npm run build` 全绿;`dao --obs` 退出码 2。
