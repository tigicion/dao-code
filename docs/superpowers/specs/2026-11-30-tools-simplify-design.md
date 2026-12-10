# 工具层精简(模型侧)设计

日期:2026-11-30 · 状态:已获用户确认

## 意图

用户要 DAO 的工具"更简单高效",两边都要(模型用起来 + 代码本身),**先做模型用起来这一侧**。
标准:模型每轮看到的工具更少、描述更短更清楚,选错工具/传错参数/多余往返更少;同时不丢用户在用的能力。
代码侧(执行链 exec_shell/process_manager/managed_shell/shell_runner/execute 约 1.5k 行、registry 兜底)是**下一轮**,本设计不碰,
但本轮删延迟加载机制属于顺带的代码收益。

## 现状(2026-11-30 实测)

- 注册 29 个内置工具;17 个每轮常驻发给模型,描述+schema 合计约 16.4KB;12 个 `shouldDefer` 需 ToolSearch 激活。
- 描述中大量是"单次事故补丁"式叙述(如 Bash 的 john 例子、Edit 的全/半角标点段、Write 的连续重写拒绝说明),每条都写成"边界+反例+举例"。
- Grep 14 个参数,AskUserQuestion 两种调用方式并存(schema 1.7KB)。
- 已坏/失效:`SendUserMessage` 的附件只回给模型、不到用户;`CronCreate` 的 `durable=false` 分支未实现(显式传才拒绝,默认可用,与 Schedule 完全重复);`/batch` 提示词要求 `agent` 工具传 `tasks:[...]`+`isolate:true`,Agent schema 并无这两个参数。

## 目标 / 非目标 / 反目标

- **目标**:常驻工具描述+schema ≤ 7KB;删掉下表工具;AskUserQuestion 体验变好且代码不增;评测不退化。
- **非目标**:执行链重构、MCP、权限系统、压缩;不新增任何工具或参数。
- **反目标**(做到了也算失败):评测通过率下降;某条被删的护栏说明对应的事故复发而代码层没兜住;用户在用的斜杠命令/CLI 失效。

## 方案对比(已选 C)

| | 做法 | 取舍 |
|---|---|---|
| A | 只重写描述,工具/参数不动 | 风险最低,只解决"读得累" |
| B | A + 删并重叠工具与冷门参数 | 同时减少选择错误和参数错误 |
| **C(用户选定)** | B + 删掉绝大多数延迟加载工具,向 Claude Code 最小工具集看齐 | 最省、可顺带删掉延迟加载机制;代价是模型失去几个自主能力(见下表) |

## 删除清单(用户已逐条确认)

| 工具 | 处理 | 失去的能力 / 保留的替代 |
|---|---|---|
| ListDir | 删 | Glob / `Bash ls`;`/debug-session` 提示词(builtin.ts:26)改用 `Bash ls`(Glob 的 walk 忽略 `.dao`);删 identity.ts 的 LS 映射 |
| SendUserMessage | 删 | 模型直接输出文本 |
| NotifyUser | 删(连同 `ctx.notifyUser`) | 回合结束自动通知(`index.ts` NOTIFY_MIN_MS)保留 |
| EnterPlanMode / ExitPlanMode + **整个规划模式** | 删(用户决定:用不到) | 一并删:`/plan` 命令(commands.ts)、`session.mode`/`Mode` 类型与切换(session.ts:134、tools_for_mode.ts 的 plan 分支,`apiToolsForMode` 退化为单一路径)、loop.ts:270 plan 拒绝逻辑、`ctx.setMode`、TUI 状态栏 plan 标记与 MODE_KEYS/补全里的 plan、index.ts displayMode 与 /mode 输出里的 plan 片段、i18n `ui.status.planMode`;`Capability` 的 `"plan"` 值并入 `"read"`。settings.ts:27 的旧值兼容保留 |
| EnterWorktree / ExitWorktree | 删 | 连带删死代码:`ctx.createWorktree`、types.ts `activeWorktree`、runAgent.ts `worktreePath` 分支(无调用方)、cleanup.ts 孤儿 worktree 回收(确认无其它来源后) |
| Config | 删 | `/theme` |
| CronCreate / CronDelete / CronList | 删 | Schedule 覆盖 |
| Monitor | 删 | Bash background + JobOutput;连带删 process_manager 专用钩子、JobOutput/JobStop/exec_shell 描述与代码里的 Monitor 引用 |
| NotebookEdit | 删 | Edit 改原始 JSON |
| **Schedule** | **保留并常驻**(用户决定:删了模型就不知道怎么建定时任务) | 用户已有条目用 list/remove 管理 |
| LSP / RepoMap | 保留,仍按配置注册 | 去掉 `shouldDefer`,配置开启即常驻可见 |

删完后不再有内置延迟工具 → **删除 registry 的延迟加载机制**(`shouldDefer`、`activatedDeferred`、`searchAndActivateDeferred`、占位 schema、dispatch 里"延迟工具未激活"报错分支、`toApiTools` 的 `hideUnactivatedDeferred`)。
`ToolSearch` 只服务 MCP:**启动时按 MCP 配置里是否有 server 决定注册与否**(按配置不按运行时数量,会话内 tools 数组稳定,`/mcp` 中途开关不影响),描述只讲 MCP;删掉 index.ts 那段"必须无条件注册"的历史注释。Schedule 去掉 `shouldDefer` 后变常驻(约 0.5KB,压缩描述)。

所有引用点同步清理:`agent_tools.ts` 禁用清单、`loop.ts`(plan 模式拒绝文案里的 ExitPlanMode、worktree cwd 注释)、`permissions/engine.ts`、`permissions/identity.ts`、`execute.ts`、TUI `App.tsx` 动词表、i18n、`system_prompt.ts` 中英文里点名这些工具的句子(含"部分低频工具需 ToolSearch"段)、相关测试。

## 描述重写规则

每个常驻工具描述按三块写,总长尽量 ≤ 3 行:**做什么 / 什么时候用(和相邻工具怎么分) / 关键限制**。
- 每条要删的句子,先 `git log -S` 查它当初对应的事故:**代码已兜住**(如 Write 连续重写拒绝、Edit 标点差异报错已在报错文案里说明)→ 删,因为报错时模型自然会看到;**代码没兜住、纯靠描述防的** → 压成一句保留。
- 报错文案里已有的指引不再在描述里重复(原则:规则靠代码执行、靠报错教学,不靠预先灌输)。
- 中英文描述同步重写。
- 冷门参数删除:Grep 候选删 `only_matching`、`match_context`、`multiline`、`offset`、`type`,before/after 并入 context。判据:在 `evals/terminal-bench/jobs/` 轨迹 + `~/.dao` 会话日志里统计**模型实际传过**(非 schema 文本)的次数,0 次删,有使用留。已知:`only_matching:true` 在 bench 轨迹中 0 次(bbaae9d 为 sanitize-git-repo 加的,删时一并删 `scripts/verify-grep-only-matching-replay.ts`)。
- **参考业界**:重写前先对照 Claude Code、Codex CLI、OpenCode 等主流 agent 的同名工具描述与参数设计(长度、结构、哪些规则写在描述里/哪些靠报错),**只借原则不拼内容**:不把各家的规则叠加进来,不为对齐别家而加参数;参考的结果只能让描述更短、参数更少,做不到就保持现状。
- Bash:长任务策略段压成两句(会超过几分钟的命令用 background,结果自动送达不要轮询);删 john 例子、Monitor 引用、重复的"别用 Bash 拼 grep/cat"(保留一句)。

## AskUserQuestion 改进(不增复杂度)

1. 只保留一种调用:`questions`(1–4),每题 `{question, header?, options?: {label, description?}[], multiSelect?}`;删简写分支。
2. TUI:description 作为 label 下方一行灰字显示,不再拼成 "label - description";**返回给模型的只有 label**。
3. 显示 header,多题时显示 "1/3" 进度。
4. 描述压到约 5 行,新增一条:"有推荐项就放第一个,label 末尾加(推荐)"。
5. `ctx.askChoice` 签名改为接收 `{label, description?}[]` + 可选 `{header, progress}`;其它调用方(`loop.ts:194` 限流选择、index.ts 两处)传纯 label 对象即可。选项窗口高度按每项 2 行计。`(推荐)` 后缀是 label 的一部分,原样返回。
6. 自动附加的"自己输入/先讨论一下"、多选、headless 降级等行为不变。
预期代码行数净减少。

## /batch 修复

Agent 没有 `tasks`/`isolate`,也不为此新增参数。改 `/batch` 提示词:**同一条消息里多次调用 Agent 并行派发**,子任务必须触及不相交文件(在共享工作树上并行),其余步骤不变;去掉 worktree/分支相关表述,并把 `/batch` 的 description 同步改掉"worktree 隔离"字样。

## 验证

0. **改前冒烟**:写一个小的工具选择冒烟集(约 8 条 headless 提示,覆盖:按名找文件、按内容搜、局部改文件、长命令后台跑、问用户选择、建定时任务、读大文件、搜网页),记录每条的工具调用序列、参数错误次数、轮数;改后同集复跑对比。比完整评测便宜,先跑它。
1. 单测全绿(`npm test`),删工具对应测试一并删/改。
2. 改前跑基线、改后同参数复跑对比:`node evals/run.mjs`(`EVAL_RUNS=3`)+ `node evals/skills-trigger.mjs`。任何退化先查原因再定是否回补描述。
3. 写一个小脚本(放 scripts/)统计 `apiToolsForMode(normal)` 的 JSON 字节数作为口径,改前改后各测一次,确认 ≤ 7KB。
4. AskUserQuestion 无法 headless 评测:单测覆盖返回值只含 label、进度/header 渲染;再手动在 TUI 跑一次单选、多选、多题。

## 留给实现者

- 每条描述的具体措辞;Grep 参数取舍以使用频次为准。
- `ctx.createWorktree`/`agent/worktree.ts` 是否还有其它调用方,无则删。
- 提交按"删工具 → 删延迟机制 → 描述重写 → AskUserQuestion → /batch"拆分,便于定位评测退化。
