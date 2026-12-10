# 更新日志 / Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 新增

- `--mcp-config <文件>`(可重复)与 `--append-system-prompt-file <文件>`:只对本次会话额外加载 MCP 配置、追加系统提示,不写任何配置文件;与 Claude Code 同名同义。指定文件不存在时报错退出。用于 IDE 终端等外部工具临时给 dao 挂上 MCP 与用法说明。

### 变更(精简,破坏性)

- 不再自动加载工作区 `.env`(包括 `DEEPSEEK_API_KEY` / `ARK_API_KEY` / `DAO_*`),请改在 shell 里 `export`。原因:不受信任仓库的 `.env` 能在信任检查之前设置 `DAO_TRUST` / `DAO_AUTO_APPROVE`。
- 删除 `--obs`(Laminar 观测旁路),现在是未知参数,退出码 2。
- 删除 `/recovery`。崩溃后续写时,已发出但没有结果的工具调用补一条"结果未知,先核实"的结果。
- 删除代码库地图与 `DAO_REPO_MAP_TOKENS`。
- 删除非 TTY 的 readline REPL:管道 stdin 读完后作为一条一次性提示词运行,管道里的 `/命令` 不再分发。
- 会话改存 `state.json` + `background.json`(会话锁 `owner.lock`),移除 SQLite / `better-sqlite3`。只有 `session.db` 的旧会话续写时只恢复消息,后台运行不恢复;不带 id 的 `dao -c` 找不到本版本之前创建的会话,请用 `dao -c <id>`。
- 系统提示的环境段不再列出工具链版本。
- 工具参数名对齐 Claude Code:`Glob` 的 `glob` 改为 `pattern`,`Read` / `Write` / `Edit` 的 `path` 改为 `file_path`。原因:模型按 Claude Code 的签名调用,频繁传错参数名。读取这些工具 `tool_input.path` / `tool_input.glob` 的钩子脚本需改用新字段名(与 Claude Code 钩子一致)。

### 变更

- headless 运行不再强制首步调用 `TodoWrite`。
- `Write` 不再拒绝对同一文件的第二次整文件重写。
- 工具调用多传了 schema 里没有的参数时不再整次报错:空值(`""` / `null`)直接忽略;有值的照常执行,结果末尾提示哪些参数被忽略。`Grep` 去掉 strict 校验。
- `Edit` 的 `old_string` 匹配不上且不是标点形近问题时,报错里附上文件中最接近的原文(带行号),模型照着改一次就能对,不必再 Read。
- `Bash` 不再自动备份数据库文件,也不再自动运行 `dpkg --configure -a`。
- 内置斜杠命令优先于同名的自定义命令与技能;`/help` 由命令表生成。
- 思考块与工具输出默认只显示 3 行(原 6 / 8 行),折叠时每行截到一屏宽;ctrl+o 展开全量。
- 选择器显示全局行号(滚动不变),数字键可多位输入:能唯一确定时直接选中,否则跳到该行等下一位或回车;≤9 项时与原先一样按下即选。
- 结果未知或已中断的后台运行不再挡住自动唤醒,作为需要处理的事件交给模型。
- stdin 是终端而 stdout 被重定向(如 `dao > log`)时,在 stderr 提示正在等输入(Ctrl-D 结束)。
- 提示词不再倾向多派子代理:去掉 explore「可并行派多个」与长任务模式里「善用并行 / 并行派」,只说明可以并行,数量由模型自定。
- 子代理因限流 / 过载 / 网关并发上限(429、529、`max_concurrency`)失败时,结果里附一句"可能同时派发过多,可减少数量后重派"。

### 修复

- Bash 工具行:多行命令只显示首行且无提示、80 字处截断不带 …(如 `rm -rf <半截路径>`);现在显示首行 + "(+N 行)",截断带 …。`[exit 0,运行 Ns]` 结尾行不再显示,成功且耗时 ≥1s 时只显示耗时。
- `/model` 等列表第 10 项起不显示编号。
- 切换模型的校验请求超时从 10 秒放宽到 30 秒,超时单独提示"响应超时";慢网关(如京东 llm-gw 上的 GLM)不再被误报为"网络不通"。
- `/config` 可以正常使用。
- Ctrl-C / SIGTERM 退出时先把后台状态落成 paused,`dao -c` 不再自动续跑被停掉的轮次。

### 工程

- `index.ts` 拆为组合根,参数解析、子命令、装配、headless 与交互运行移到 `src/cli/*`;斜杠命令合并为 `src/commands/slash.ts` 单一命令表;`App.tsx` 拆出行渲染、状态栏、选项构造与输入编辑,七个选择器合并为通用 `usePicker`。
- 删除启动时的工具链探测、补投递队列与逐工具预写日志。
- 移除依赖 `better-sqlite3`、`@types/better-sqlite3`、`web-tree-sitter`、`tree-sitter-wasms`、`@lmnr-ai/lmnr`。

## [0.6.0] - 2026-12-01

### 变更(破坏性)

- 删除 Anthropic provider;配置里已有的 anthropic 账户在加载时丢弃。
- 删除价格估算:状态栏与 `/cost` 不再显示 ￥,删除 `DAO_MAX_BUDGET` / `DAO_MAX_BUDGET_HARD` / `DAO_PRICE_*`。`/cost` 保留 token 用量与缓存命中率。
- 删除写死的模型表。模型清单与属性(上下文窗口、输出上限、图片输入)改为线上获取:当前账户 `/models` > models.dev 全局索引 > 默认值。

### 变更

- 编码套餐的 `/model` 只列套餐清单:火山、智谱取 models.dev 套餐条目,千帆取 tokenplan 端点自己的 `/models`;不再列出火山端点返回的整个方舟平台目录。
- 账户 `/models` 剔除服务端标明不能调工具、不输出文本或即将退役的条目。
- 新账户初始模型:编码套餐直接探针渠道默认模型;其它端点目录里有默认模型就用它,不再自动追"最新发布"的模型。
- models.dev 数据提取后缓存到 `~/.dao/cache/models-dev.json`(6 小时有效,失败退避 10 分钟);安装包内置发版时的快照,内网/离线首次运行也能查到模型属性。快照整体替换不合并,deprecated 的模型不收录。

### 修复

- 带版本号的模型 ID(如 `doubao-seed-2-1-pro-260628`,256K)不在旧表里时被当作 1M 窗口。
- 官方端点判断在 baseUrl 带尾斜杠时各处结论不一致。

### 工程

- 模型目录逻辑收敛到 `model_catalog.ts` 与 `models_dev.ts`;`validate_key.ts` 只保留 `probeModel`。删除 `account_models.ts`、`plan_models.ts`、`auth_wizard.ts`、`session/cost.ts` 与 `commands.ts` 里不可达的 `/model` 分支。
- `bundle` / `prepublishOnly` 先运行 `scripts/sync-models-dev.ts` 刷新内置快照。

## [0.5.18] - 2026-12-01

### 变更(精简,破坏性)

- 删除规划模式(`/plan`、`EnterPlanMode`/`ExitPlanMode` 与只读工具过滤)。
- 删除工具 `ListDir`、`SendUserMessage`、`NotifyUser`、`Config`、`Cron`、`NotebookEdit`、`Monitor`、`EnterWorktree`/`ExitWorktree`、`SkillInstall`;删除工具延迟加载,`ToolSearch` 仅在配置了 MCP 时注册。
- 删除反思层、子代理自检与进度提醒,删除影子 git 检查点与 `/restore`、`/dod`,删除 Agent Deck 面板桥接与外来技能自动适配,删除回合轮数上限。
- 代码库地图默认关闭。

### 变更

- 系统提示词精简一半以上:合并重复段落,删去冗长解释与运维细节。
- 重写常驻工具描述,精简 `Grep` 参数,系统提示只列工具名。
- `AskUserQuestion` 统一为单一调用方式,说明分行显示,显示标题与进度;无人值守时提问带选项。
- `/batch` 改为同一消息多次调用 `Agent` 并行派发。
- 技能:开关即时生效,每轮自动发现技能,`code-review` 合并到 `verify`。
- MCP:启动时并行连接。
- 压缩重做,主循环拆分并精简空响应恢复。
- 新增 `dao --help`;未知 `--参数` 报错退出;`schedule` 子命令支持小写。

### 修复

- `Grep` 传入已删参数时报错而非静默忽略,截断提示给出续看方法。
- MCP 工具名、`isError`、图片结果与并发重连问题。
- 技能模块若干缺陷;`/mcp add` 后补注册 `ToolSearch`。

## [0.5.17] - 2026-11-30

### 变更(子代理与后台任务精简,破坏性)

- `Agent` 一律后台运行,参数只剩 `description` / `prompt` / `agent_type`;删除 `tasks[]`、`background`、`fork`、`isolate`/`isolation`、调用级 `model`/`mode` 与前台转后台。同时运行最多 10 个,超出排队。
- 删除工具 `TaskWait`、`TaskOutput`、`TaskGet`、`TaskList`、`TaskStop`、`TaskCreate`、`TaskUpdate`、`TaskSend`、`MessageParent`、`BashOutput`、`KillShell`;后台任务统一用 `JobOutput`(无参列出全部)与 `JobStop`。
- 回合结束时若仍有后台任务,交互模式与 headless 都进入等待,任一完成即注入结果并开新一轮;不再需要也不再提供等待工具。
- 内置子代理只保留 `general-purpose` 与 `explore`;删除子代理续跑(`/recovery continue`)、子代理 hooks、专属 MCP、skills 预加载、周期摘要与转录落盘。自定义 `.dao/agents/*.md` 只认 name/description/tools/model,旧字段读到忽略。进程重启时被中断的子代理以失败结算。
- 子代理的系统提示词改为「角色提示词 + 项目指令(CLAUDE.md/DAO.md 等)+ 环境信息」,不再继承主代理的整份系统提示词;`explore` 仍不带项目指令。

### 变更

- 主代理运行中提交的补充要求和子代理结果会在下一次模型请求中一起处理。同一批后台结果排在用户追加要求之前，纯文本答复收尾时也会检查新消息。
- 精简输入框下方的权限切换提示。暂停会话时隐藏常驻提示，仅在仍有后台任务运行时显示其状态。
- 首次配置和添加账户时自动取名、查询模型。密钥输入使用遮罩。`/model` 实时查询当前账户，支持选用新发布的模型及手动填写模型 ID。
- 回合结束后按事件等待后台任务：任一任务结束即唤醒，不再只等前 32 个，普通进度不唤醒模型。
- 同一条消息派出的多个后台任务按批交付：全部成功后一次唤醒模型汇总，不再每到一个结果就回一句"继续等"；任一失败、取消或需要处理时立即唤醒，用户输入和其他独立任务照常立即交付。
- 后台 Bash 可加 `service=true` 标记常驻服务(开发服务器、数据库等)：会话和一次性运行不等它结束，一次性运行退出后服务继续运行，可用 `dao -c <会话>` 续写后按原 id 停止。
- Monitor 直接复用后台 Shell 作业，只有一个 id；持续有输出时也按窗口分批推送，结束通知只有一次。
- 后台进程按会话归属，切换会话后不会列出或误停上一会话的进程；`/tasks` 与 `JobOutput` 共用同一份清单，能看到后台 Shell，排队中的子代理标为 `queued`。
- `/mode`、`/tasks` 等查询与未知命令不再打断后台等待；运行中第一次按 Esc 只取消排队的追加输入，当前回合继续。
- `/recovery decide` 可确认历史中断的任务，确认后不再挡住新任务，重启后也不再要求确认。

### 修复

- 停止后台进程时，SIGTERM 宽限期后仍未退出会补发 SIGKILL，拦截 SIGTERM 的进程也能结算。
- 同时调用 `JobOutput` 不再吞掉 Monitor 要推送的输出行；切换会话再切回后 Monitor 继续推送。
- `/exit`、`/quit` 先停下当前回合再退出；`/recovery decide` 写入失败时整体回滚。

### 工程

- 删除无生产调用方的 XML 通知队列与备用续跑循环，后台结果只经调度器送达。
- 后台评测统计新增「纯等待回合」。

## [0.5.16] - 2026-11-29

### 变更
- 权限改为边界式判定：工作区内直接放行，只有越界写入、读写凭据文件、MCP 工具和灾难命令才询问。删除 auto 模式、分类器和 deny/ask 规则(旧字段读入后忽略，自定义拦截改用 PreToolUse hook)。
- 权限模式只保留「默认」和「免审批」两种，原「全权放行」改名为「免审批」，状态栏只显示模式名。
- 记忆改为文件记忆：MEMORY.md 作索引，用 MemoryRead/MemoryWrite 读写，删除旧的八道机制和子代理 agent memory。在记忆目录内编辑、删除单个文件不用审批。

### 修复
- `curl … | node -e '…'`、`| python3 -c`、`| python3 脚本.py` 这类管道只把下载内容当数据，不再误判为"下载即执行"；`| sh`、`| bash -s`、`| python3 -` 仍需确认。
- worktree 与主仓库共用记忆；记忆目录防止符号链接逃逸；续写会话时换用当前系统提示。

## [0.5.15] - 2026-10-22

### 新增
- 接入 Agent Deck 本地面板协议，支持会话观察、消息提交、暂停、托管问答与一次审批，以及安全边界内的权限切换；面板断连后 Agent 继续运行。
- 终端标签页增加彩色状态圆点与任务命名，支持自动使用首条任务及手动命名。

### 变更
- 模型清单统一为属性表，集中维护上下文窗口、图片能力和已核实的输出上限；按官方资料更新各渠道模型，保留自定义网关兼容行为。
- 官方 GPT-6 三档模型使用 Responses API，支持流式工具调用、加密推理项续写、图片、用量统计及对应的凭证探针。

### 修复
- 修复模型选择器和图片能力提示的迁移遗漏，辅助模型按渠道选择当前 Flash 模型。
- 修复 `--model` 的参数值被误当成一次性任务文本，确保托管交互会话正常启动；补齐托管选择题、中断与会话切换处理。
- 补充 Deck 协议与真实 CLI 流程测试，清理 UI 测试残留组件，并处理临时 Git 目录清理竞态。

## [0.5.14] - 2026-10-20

### 修复
- 后台 Shell runner 检查临时目录权限和 Unix socket 路径长度，不可用时回退到 `/tmp`，并向子进程传递可用的 `TMPDIR`，修复继承 root 临时目录时启动失败的问题。
- runner 启动阶段保留日志及退出信息；确认未发出执行许可的失败记为 `failed`，恢复会话后也不会误变成 `unknown`、阻塞后续命令。
- `/recovery` 提示区分未决工具的 `resolve` 和未知后台任务的 `decide`。

## [0.5.13] - 2026-10-19

### 修复
- 统一所有子 agent 的模型解析，移除缺配置时猜测 DeepSeek 模型的兜底；显式模型 ID 原样保留，后台调用支持模型和模式覆盖。
- 旧转录恢复时统一显示与执行模型，持久任务仍保留已保存的完整模型 ID。
- 修复辅助模型选择对非 DeepSeek provider、自定义端点及其他模型族的误判；网页提取和压缩摘要跟随当前账号/模型，反思请求保持模型与端点快照一致。
- 技能转换不再生成固定 DeepSeek 模型指令，并使旧适配缓存失效。

## [0.5.12] - 2026-10-19

### 修复
- `explore` 子代理默认继承当前主模型，不再固定请求 `deepseek-v4-flash`，避免自定义网关报“模型不存在”；仍可通过 `DAO_EXPLORE_MODEL` 显式指定完整模型 ID。
- 子代理调用保留自定义模型 ID 的大小写和渠道后缀，不再将包含 `flash` / `pro` 的名称误改为 DeepSeek 模型；调用级 `inherit` 正确覆盖 agent 定义。
- 派发时使用当前会话模型快照，模型展示与实际执行选择保持一致；同步更新模型选择提示和文档。

## [0.5.11] - 2026-10-19

### 新增
- **子 agent 执行面板**：按 `Ctrl+T` 查看任务状态、耗时、工具调用次数和最近输出，支持上下选择与历史翻页；关闭面板不会中断任务，查看进度不请求模型。

### 变更
- 子 agent 默认轮数上限从 200 提高到 500，新增 `DAO_SUBAGENT_MAX_TURNS` 配置；调用级覆盖和 agent 定义中的 `maxTurns` 优先，主会话预算保持独立。

### 修复
- 前台子 agent 同步保存中间消息，执行面板可查看其进度。

## [0.5.10] - 2026-10-19

### 修复
- fork 子代理读取最新会话历史，恢复或替换消息数组后仍保留完整上下文。
- 持久化执行异常时补齐工具结果配对，等待已启动的并发调用结束，并仅标记当前执行范围的未决操作；核实后可继续对话。
- TUI 和 REPL 的状态查询与显示命令保留后台等待，任务完成后仍可自动续跑。
- 自定义网关的智能判定默认使用当前主模型;分类器成功回退后在会话内复用,权限判定和子代理安全审查共享缓存,避免反复请求不存在的模型并刷屏。
- 修复 TaskOutput 在任务结束后重复返回历史消息的问题;取消真实执行先进入 canceling,执行器确认退出后才标记 canceled。

### 新增
- **后台任务持久化与恢复(第二期)**：SQLite 事务保存等待、结果投递和逐工具检查点；独立 Shell runner 支持主进程崩溃后的接管与离线结果导入。`-c`、TTY/REPL `/resume` 恢复原会话，暂停与未知结果保持暂停；`/recovery` 核实未决操作并显式继续中断子代理，`/quit --keep-background` 保留后台 Shell。
- **后台等待与唤醒(第一期)**:主会话通过 `TaskWait(ids, mode=any|all)` 显式等待;TTY、REPL、一次性 CLI 共用事件驱动调度器。普通进度不触发模型请求,完成/失败/attention 在安全边界投递,保存成功后确认消费。支持用户插话、Esc 暂停自动续跑、runId 隔离旧执行及恢复会话时提示旧等待未恢复。
- **智谱 GLM 编码套餐 provider(`zhipu`)**:OpenAI 兼容直连 Coding 专属端点
  `https://open.bigmodel.cn/api/coding/paas/v4`(协议层零改动,与 volcengine/qianfan 同骨架)。
  模型 `glm-5.3`(旗舰,1M 上下文,纯文本)+ `glm-5.3-flash`(多模态,已加入视觉模型集合)。
  覆盖全部接入路径:首启 onboarding、`/account` 添加账户、headless `--provider zhipu`;
  key 校验走最小 `chat/completions` 探针(探针模型改按 provider 默认取,智谱端点没有
  deepseek 系模型)。智能判定分类器/WebFetch 提取/记忆蒸馏非 fork 档的便宜档模型改为
  provider 感知:`glm-5.3` 主模型自动用同族 `glm-5.3-flash`,不再打端点上不存在的
  `deepseek-v4-flash`。
- **GLM 上下文窗口调整**:仅 `glm-5.2` 使用 200K(忽略大小写),其他模型统一使用
  1M,包括自定义网关上的 `GLM-5.3-joybuilder`,不再按渠道限制 GLM 系列窗口。
  `DAO_CONTEXT_WINDOW` 和 `/context-window` 手动覆盖仍然优先。

## [0.5.9] - 2026-09-16

### 变更
- **GLM 主模型智能判定分类器同族自用**:主模型为 `GLM-5.2` 时,智能判定分类器
  改用 `GLM-5.2` 自身(原先统一用 `GLM-5.3-Flash`);主模型为 `GLM-5.3-Flash`
  时仍用 `GLM-5.3-Flash`。`DAO_CLASSIFIER_MODEL` 显式设置时永远优先。
- **上下文使用情况展示改为已用/总量**:状态栏上下文展示从 `上下文 30%` 改为
  `上下文 60k/200k (30%)` 格式,直观显示已用 token 和窗口总量。
- **GLM-5.3-Flash 上下文窗口改为 200K**:`contextWindowFor` 新增 `glm-5.3-flash`
  条目(200K),并改为大小写不敏感匹配,兼容 `GLM-5.3-Flash` / `glm-5.3-flash` 等
  不同写法。
- **Read 工具读取效率优化**:模型对小文件传 `limit` 一次读完时,末尾提示
  "文件共 N 行,已全部读取;下次读小文件可不传 limit",避免对 200 行的文件
  分 10 次读;工具描述新增效率引导(小文件不传 limit 一次读完)。

## [0.5.8] - 2026-09-15

### 修复
- **智能判定分类器模型回退判据放宽**:`deepseek-v4-flash` 等分类器模型调用失败
  (网络/超时/5xx/空响应,streamChat 流式重试+非流式兜底耗尽后抛"连接…失败")
  时,旧判据只认"模型不存在/未授权"类错误,其余直接 throw → 静默转人工审批,
  用户被打扰且无提示。现改为:除上下文超限(需上层压缩)和限流(需换账号/等待)
  外,任何失败都回退主模型重试,并打印提示。两处分类器(`classifyPermission`
  与 `handoffClassifyFn`)同步修复。

### 变更
- **GLM 主模型智能判定分类器联动**:主模型为 `GLM-5.3-Flash` 或 `GLM-5.2` 时,
  智能判定分类器默认用 `GLM-5.3-Flash`(同族便宜档);其余主模型仍用
  `deepseek-v4-flash`。`DAO_CLASSIFIER_MODEL` 显式设置时永远优先。`/model`
  切换主模型后分类器自动跟随。

## [0.5.1] - 2026-09-12

### 新增
- **自定义网关 `/model` 选择器异步拉取列表**:自定义网关(baseUrl 与默认不同)时,
  `/model` 选择器异步拉取网关 `/models` 接口替换列表;网关列表序号不再限制 1-9。

### 变更
- **网关模型名归一化计费**:新增 `normalizeModelKey`(小写 + 去 `-joybuilder`/`-local`
  后缀 + 点转横杠),使网关返回的模型名(如 `Claude-Opus-4.8-joybuilder`)能命中
  `KNOWN_PRICES`。更新各模型实价表(DeepSeek/Claude/GLM/GPT 按 2026-09 官方价 + 汇率 6.8
  折算),移除独立的 `USD_PRICES` 表(统一折算后并入 `KNOWN_PRICES`)。

### 修复
- **识别 SSE 流内 error 事件(如 E2004 max_concurrency 过载)**:brpc 网关(如火山方舟)
  在 200 响应的 SSE 流里直接返回 `{"error":{"code":"E2004","message":"..."}}`,没有
  `choices`/`delta`。旧 `processPayload` 只看 `choices[0].delta`、不识别 `error` 字段,
  静默跳过 → 流式"成功"结束但无产出 → 被当成空响应 → "连续两次空响应,结束本轮"。
  现在识别后抛出可重试错误,走流式重试(指数退避)。
- **空响应重试上限从 1 次提到 2 次**(累计 3 次空响应才放弃),给服务端瞬时故障更多
  恢复机会。

## [0.5.0] - 2026-08-02

### 新增
- **环境引导信息补全**:启动时探测网络连通性(npm+PyPI)、顶层目录、系统内存、工具链版本
  (pip3/yarn/cargo),快字段同步注入系统提示词固定前缀,慢字段解耦为回合边界补投递
  (`drainEnvNotices`),不阻塞 Ink 挂载;代理凭据脱敏、补投递文案改中性措辞。
- **headless 会话 TodoWrite 强制改为运行时硬拦截**:此前只在系统提示词文案层面要求
  headless 会话开局先用 TodoWrite,真实复测确认指令注入了但模型不一定照做——改成
  `executeToolCalls` 开头硬拦截:第一批 tool_calls 没有 TodoWrite 就整批拒绝执行。
  配套新增运行时崩溃信号检测(segfault/SIGABRT/malloc corrupted 等),命中后重新
  武装这道拦截,逼模型在计划被打乱时先回头更新清单再继续。
- **`--eval` 评测模式新增 `--no-web` 子开关**:默认禁用 WebSearch/WebFetch,避免评测时
  联网抓到不该看到的参考答案。
- **系统提示词加入模型自我认知**(`model_id` + 视觉支持)。

### 变更
- **输出预算基线上调至 128000**(此前 32000→64000→128000 分批验证过),空响应重试档
  同步翻倍到 256000,不再分两档,直接用加大后的预算重试一次。
- **移除 `MultiEdit` 工具**:`Edit` 补充多处修改场景的操作指引,不再提供批量原子替换。
- **`plan` 模式收窄到交互式会话**,`ExitPlanMode` 真正阻塞审批。
- **`ToolSearch` 无条件注册**,`task_*` 工具家族不再延迟加载。
- **进度提醒三档间隔从 5/4/3 收紧为 4/3/2**。
- **`VerifyDone`/`TodoWrite` 文案改用红旗表结构**,补上"核对对象是任务原文"这句。
- **父级 `bypassPermissions`(yolo)时,子代理不再被自身声明的 `acceptEdits` 降级到
  需要人工应答的 `ask`**——此前会导致 headless 场景下派子代理做独立验证这条路径
  系统性失效。

### 修复
- **worktree 跨轮次状态丢失 + 误删已提交工作 + 目标项目 gitignore + 孤儿回收**。
- **`exec_shell` 连续 2 次撞见缺库/缺模块报错后,拒绝再来一次纯诊断探测**,逼模型
  在"装库"和"换写法"之间二选一,不再犹豫式反复确认。
- **数据库文件执行前自动备份**(硬约束替代软性提示),会话结束自动清理。
- **`grep` 长行截断显式化,`walk` 支持 `path` 指向单文件**。
- **修复 07-16 后引入的三处反停滞机制回归** + 恢复验证检查点。
- **`reasoning_content` 原样回传给 API,不再无条件剥离**。
- **`verify` 技能补回"缺工具先试装"规则**,修复 `verify_done` 移除时的回归。

## [0.4.18] - 2026-07-22

### 变更
- **`Bash` 工具去掉前台 `timeout` 机制**:前台命令不再支持自定义超时,永远跑到自然结束;
  是否该用前台等一个命令,完全交给模型自己判断(预计会久就走 `background`,而不是指望前台
  会被谁强行掐断)。此前 `timeout` 参数的 schema 描述残留"默认 120000"的过期文案(运行时早已
  改成无默认超时),给了模型一个错误动机去主动猜一个偏短的超时值,导致本可行的长耗时命令
  (如字典攻击类任务)被腰斩。系统提示词中英文版同步修正了全部隐含"超时会兜底"的过期表述。
- **`apt-get`/`dpkg` 自动恢复触发条件调整**:因 `timeout` 去掉,原来的触发条件(命令被
  DAO 自己的超时打断)永远不会再成立,改为在命令被中断(abort)时触发,避免这个已验证过的
  防护静默失效。

### 已知代价
- 无人值守场景(`--eval`/headless)下没有 ESC/Ctrl+B 这类人工中断手段,前台命令若真的
  卡死,只能靠外层任务的整体超时收场,会消耗掉当次任务剩余的全部预算。

## [0.4.17] - 2026-07-22

### 新增
- **Ctrl+B:前台任务手动转后台**:交互模式下,正在前台跑的 `Bash` 命令或 `Agent` 子代理调用明显不该再等下去时,按 Ctrl+B 手动转成后台继续执行,主循环立刻恢复响应,完成后走既有的异步通知链路回灌结果。这是纯人工触发的操作,不做任何基于耗时的自动转后台——那条路径会破坏 `Agent` 工具"前台=依赖当前结果,系统不会背着模型偷偷转后台"的既有契约,设计阶段已明确排除。
  - Bash 侧:`processManager` 新增 `adopt()`,把已经在跑的前台子进程(pipe 收集输出)接管成文件支撑的后台进程,`BashOutput`/`KillShell` 无缝复用。
  - Agent 侧:对标 Claude Code 的真实实现——不做"热摘出生成器"这种无先例的机制,而是 abort 当前子代理(级联杀掉其嵌套的前台调用)、等清理完(hooks/MCP 连接)、用已产出的消息重新发起一个异步子代理调用续接。
  - 新增前台调用注册表(`ForegroundRegistry`),挂在 `ToolContext` 上,供 Bash/Agent 前台路径共享。

## [0.4.16] - 2026-07-21

### 修复
- **auto 模式分类器不再误判子代理的调用**:此前 auto 模式安全分类器的 transcript 来源固定绑死根会话 `session.messages`,子代理走 `withModeOverride` 只换了裁决 mode,没换分类器看到的转录——子代理跑 `npm run typecheck`/`npx vitest run` 这类完全无害、与自身任务高度相关的命令时,分类器却拿根会话(甚至无关)的对话历史去判"相关性",大概率误判 BLOCK、转人工确认,导致 auto 模式下子代理频繁打断用户。现在 `PermissionGate` 支持按 gate 实例注入独立的 `getMessages`,`runAgent.ts` 把子代理自己的 `sub.messages` 接给子代理的 gate。
- **熔断跳闸不再静默降级**:分类器连续/累计拒绝达阈值触发熔断后,此前是悄悄退回全人工审批、30 分钟后又悄悄恢复,用户完全看不到任何提示,只能靠"怎么老在问我"自己反推。现在 `PermissionGate.consumeTripNotice()` 在跳闸瞬间产出一次性通知,`runTurn` 消费后通过 `events.notice` 明确告知用户。

## [0.4.14] - 2026-07-21

### 新增
- **百度千帆 Token Plan provider(`qianfan`)**:OpenAI 兼容直连 `https://qianfan.baidubce.com/v2/tokenplan/personal`,模型沿用 `deepseek-v4-pro`/`deepseek-v4-flash`(与官方一致),协议层零改动;校验探针复用火山同款最小 `chat/completions` 探针(该路径同样无 `/models`,已用真实 key 实测确认 404)。另支持该 Token Plan 的 `glm-5.2`(千帆专属,kimi-k2.6/ernie-5.1 仍不支持)。
- **`/model` 按 provider 校验 + 循环**:新增 `MODELS_BY_PROVIDER` 注册表,`/model`(无参)在当前 provider 已知模型间循环(deepseek/火山两档 pro/flash;千帆多一档 glm-5.2),`/model <name>` 对不在该 provider 列表里的模型给出可选项提示,不再是无校验自由文本。
- **`/account` 加账户支持选择 provider**:此前新建账户会静默硬编码 `deepseek`,无法通过 UI 添加第二个火山/千帆账户;现在粘贴 key 后会问一句 provider(回车默认 deepseek)。
- **限流时菜单直接切换账号**:交互场景触发限流(429)时,选择菜单动态列出除当前账号外的全部账号,选中即可切换并立即用新账号重试同一请求,不用中止本轮再手动跑 `/account`。切换是持久的(等同手动切换),不是仅本轮临时借用。
- **`enter_worktree`/`exit_worktree` 工具**:仅在用户明确要求时,把文件读写/`exec_shell`/`verify_done` 的路径解析根切到一个新建的 git worktree,项目身份(memory/MCP/LSP/skills/settings)不受影响,仍指向原项目。
- **`monitor` 工具**:起一个后台监控,把命令的 stdout 按行(200ms 内的多行合并)实时推送成通知,不用像 `exec_shell_poll` 那样反复主动轮询。
- **`task_output` 工具**:增量读取一个后台子代理任务自上次查询以来新产生的中间消息,运行中就能看进度,不用等 `task_get` 给最终结果。
- **运行中排队输入(steering)改为回合内直接注入**:敲回车排队的补充输入现在会在当前回合的下一个工具轮边界直接注入,不用等整个回合跑完才当新一轮处理;ESC 支持两段式——排队未消费时先只取消排队,再按一次才真正中断当前回合;中断回填输入框后按 ↓ 可一键清空,不用逐字删除。
- **后台 shell 完成自动通知**:`process_manager` 新增通知队列 + `onChange` 回调,进程退出时自动把结果回灌给模型,不再需要模型手动轮询 `BashOutput`;`Bash` 工具描述同步说明超时上限(600000ms),`sleep` 拦截阈值从 ≥5s 降到 ≥2s(与 Claude Code 对齐)。

### 变更
- **延迟加载工具改为完全隐藏,不再发占位空 schema**:此前未激活的延迟工具(`monitor`/`cron_*`/`task_*` 等)仍会以"占位空 parameters"的形式出现在发给模型的可调用工具列表里,模型容易没读系统提示就直接按空 schema 传 `{}` 硬调,触发 schema 校验失败后才被动引导去 `ToolSearch`(真实撞见过 `TaskGet`/`CronCreate` 被这样连续误调好几次)。现在改为未激活的延迟工具整条不出现在工具列表里,必须先 `ToolSearch` 激活才可见可调;原有的报错兜底文案保留作为第二道防线。
- **账户切换/新增全字段同步**:`/account` 切换或新增账户后,除已有的 `baseUrl`/`apiKey` 外,`provider` 与实际发请求用的 `session.model` 现在也会同步更新(此前遗漏,靠"各 provider 模型串巧合相同"才未暴露);反思节奏判定改读实时 `provider`,不再用启动时的快照。
- **`/logout` 文案修正**:准确描述"删除整个账户(provider/baseUrl/model/key 一起删)",不再暗示"只清了 key"。
- **工具体系对齐 Claude Code**:`grep_files`/`todo_write`/`exec_shell`/`skill`/`ask_user` 参数补齐;低频工具(`notebook_edit`/`cron_*`/`task_*`/`lsp`/`config`/`plan_mode`/`enter_worktree`/`exit_worktree`/`monitor` 等)改为延迟加载,需 `tool_search` 激活后才发完整 schema;工具名统一改为 PascalCase 命名风格(如 `Grep`/`Glob`/`Bash`)。
- **进度提醒机制默认关闭**:连续多轮无实质推进时追加的静态提醒(`noProgress` 计数器驱动),此前无条件生效,现在需要显式传 `--progress-advice` 才开启——这是和 `--reflect-challenger`(挑战者/纠偏者 LLM fork)完全独立的另一套机制。
- **移除 `verify_done` 工具**:收尾验证统一改为派 `verify` 子代理独立验证,非琐碎改动(3+ 文件编辑、后端/API 改动、基础设施变更)强制要求。

## [0.4.12] - 2026-07-20

### 变更
- **auto 模式下解释器类 Bash 命令(python/node/bash/ssh/eval 等)统一走分类器**:即便用户配了对应的 allow 规则,auto 模式也会将其降级为 ask、交分类器判断,不能靠一条 allow 规则绕过(`dangerous_patterns.ts`)——防止用规则悄悄放开任意代码执行。
- **权限 deny 规则明确为不可协商**:系统提示与拒绝文案同步说明——deny 是硬拦截,用户同意也无法覆盖,遇到不应重试或反问用户能否执行,只能由用户自己改 `.dao/settings.json`。
- **Edit/MultiEdit 的 old_string 未找到时新增标点误配诊断**:精确匹配失败后,会用"形近字符"(全角/半角标点、直弯引号、连字符家族 - vs — vs –、不换行空格等)归一化再匹配一次,命中则在报错里直接指出第几个字符、两边分别是什么(含 Unicode 码点),而不是只说"未找到"让人瞎猜——这类误配此前会让模型放弃 Edit 转去写更能容忍偏差的脚本,反而绕开了权限审批的快速路径。

## [0.4.11] - 2026-07-19

### 变更
- **子代理前台/后台改按依赖关系判断,不是耗时**:去掉"前台子代理跑超过 60 秒自动转后台"的隐藏计时器——参考 Claude Code 的模型,前台/后台是派发时的显式声明(`Agent` 工具的 `background` 参数),不该被任何运行期事件静默覆盖。工具描述(中英文)相应改写:判断标准是"下一步是否依赖这个结果",不是"跑多久"。真要打断一个跑太久的前台调用,用户自己 ESC(已验证能正确中止还在跑的前台子代理)。

## [0.4.10] - 2026-07-19

### 新增
- **状态栏显示后台 shell 数量**:`Bash` 工具 `background=true` 启动的后台进程存在时,状态栏显示 `⎈ N shell(s)`(金色),2 秒轮询刷新——后台 shell 的启停不触发任何事件,只能主动轮询;进程退出后自动消失。
- **`--eval` CLI 评测隔离开关**:等价于同时 `--no-memory --no-skills --no-mcp --no-hooks --no-project-instructions`,每个子开关也可单独使用;`--no-skills` 一并隔离自定义子代理定义(`.dao/agents`)和自定义 slash 命令(`.dao/commands`)。用于评测场景隔离本机个性化配置,避免结果混入不该有的记忆/技能/钩子影响。`terminal-bench` 适配器已接入。
- **`perm-trace.jsonl` 区分分类器自动放行 vs 真人审批**:`auto` 模式下此前"LLM 分类器自动放行"和"真弹窗问了人"合并记成同一个 `source:"ask"`,没法回答"到底打扰了几次人"。现在拆成 `classifier`/`human` 两种来源。

### 修复
- **反 sleep 拦截堵不住复合命令**:原正则只匹配纯 `sleep N`,`sleep N && 其他命令` 这类复合命令能绕过拦截——真实撞见一次 session 里模型连续用 `sleep 45`/`60`/`270` 等复合命令阻塞会话合计 6+ 分钟。改成匹配"以 sleep 开头的复合命令"前缀。
- **`Bash` 工具拦截 `python3 -c` 分析小文件的反模式**:一次性文本/日志分析动不动就现写 `python3 -c` 内联脚本,而不是用 `Grep`/`Read`——真实撞见一次调查任务里连续 10 次 `python3 -c`,涉及文件全部 <20KB,没有一次真需要脚本。命令里能提取出一个存在且不大(≤200KB)的文件路径时第一次就拦;提取不到路径时退回"连续 3 次"兜底提醒。

## [0.4.1] - 2026-07-08

### 新增
- **一次性调用(headless `-p`/eval)trace 落盘**:此前是交互式/非交互管道/一次性三种运行模式里唯一没有完整结构化 trace 的一条,现在跟另外两种一样落盘 `state.json` + `cache`/`tool`/`perm`/`memory`/`skill` 各审计 jsonl。同时把 `reasoning_content` 从"只推流给 UI 显示"改为累积落盘(`reasoningContent` 字段),但组包发给 API 的请求体里剥掉这个字段——只存档,不重发,不占请求前缀 token。
- **记忆纠错闭环**:回合末反思器新增 `corrections`/`confirmed` 两类输出——被实测推翻的记忆 supersede/revise,被实测证实的续命(`touchMemory`),纠错理由落 `corrected` trace 可复盘。`feedback` 类记忆升级为硬门,缺"为什么/怎么用"直接丢弃不落盘。
- **三作用域记忆合并 pass**:会话启动期后台非阻塞跑一次 `maybeConsolidate`(project/user/knowledge 各自按节流跑),把语义重复的记忆合并为 canonical 条目、旧条目 supersede,`/audit` 记忆报告消费合并事件。
- **i18n 三层双语适配**:系统提示词、工具描述/工具返回文案、TUI 摘要全部走 `t(key)`,和此前只覆盖 onboarding/主循环 UI 的范围打通。
- **skill_install 装完自动加载**:不用重启会话,新装的 skill 立刻追加进当前上下文目录。
- **Laminar 可观测性(`--obs`)**:`streamChat`/`runTurn`/`toolExec` 三层 span 包装,异常事件埋点(`cache_low`/`reflect_fired`/`tool_error`),trace 带 session id 与版本元数据,启动自动读 `.env`(免手动 export key)。关闭态零开销直接透传。
- **记忆效果评测框架**(`evals/memory/`):提取(覆盖率/画像/精确率/质量)与召回(P/R/F1 + 相关性缺口)两条评测轨道,LLM 评审器(rubric + 容错解析 + K 次多数票)+ 脱敏器 + 人工金标锚点,已跑出首轮真实基线。
- **SWE-bench Verified 推理适配器**(`evals/swebench/`):裸跑版(宿主临时目录)+ 容器进驻版(官方 harness 建的精确环境容器里跑,判定阶段直接复用镜像)。
- **terminal-bench 自定义 agent 适配器**(`evals/terminal-bench/`):接进官方 `AbstractInstalledAgent` 接口,容器里装 Node 22 + `npm i -g dao-code`,headless 一次性调用完成任务;API key 走官方 `_env` 注入机制,不落进被录像的 tmux 会话。
- **trace 物化 + 可导航 HTML 摘要**:把 `state.json` 拆成"每条消息一个文件"的可导航目录(仿论文分析轨迹的输入形式),配一份自包含的 `trace.html`(按轮时间线、思维链、工具调用、缓存命中率图表)。SWE-bench 与本地/OSS eval 三条路径都已接线。
- **`docs/harness/`**:系统提示词/工具/中间件/技能/子智能体配置/长期记忆六大组件的当前实现快照(区别于 `docs/architecture`/`docs/design` 的历史设计文档),配一份真实 wire 内容生成脚本(`npm run debug:harness-wire`)。

### 变更
- **⚠️ 破坏性变更:去掉环境变量 API key 支持**——不再读 `DEEPSEEK_API_KEY`/`ARK_API_KEY`/`.env`,统一走 profile(`~/.dao/config.json` + 钥匙串,`/account`/`/login` 管理)或 headless 的 `--api-key <key> --provider <deepseek|volcengine>` CLI 参数。原因:env key 会静默覆盖 profile、且在 `/account` 选择器里不可见,排查困难。
- **记忆提取信号化**:从"按记忆类型分类"改为"按信号源定位",提取排序去保守化并补充示例。
- **反思节奏**:DeepSeek 官方 key 每回合都触发反思;火山引擎(Volcengine)保留原有的自适应节奏(连续无收获自动放慢)。
- **记忆去重**:收敛为精确键匹配(不再用字符相似度),真删除支持;子代理增加自挑战(连续失败/同错复发时就地自省,不额外起 fork)。

### 修复
- 技能选择器/`ask_user` 选项列表过长时加窗口滚动,选中项始终在可见范围内。
- `multi_edit` 补齐 diff 展示 + diff 行着色。
- 审批弹窗(问题/"先讨论一下")ESC 现在会正确打断本回合让位给用户;`auto` 模式下 `web_search`/`fetch_url` 不再弹审批(deny 规则仍覆盖)。
- 记忆合并 pass 从"启动期同步阻塞"改为"后台非阻塞",不再让三天一次的 LLM 合并调用卡住启动。
- 两处评测判据假阴性:L1 原型过严、valibot pass2pass flake。

### 工程
- `evals/` 新增 reflect eval harness + 跨项目记忆泄漏 recall 回归用例。
- TUI 测试消除一处 CI 偶发 timing flake(轮询替代单次 delay 断言)。

## [0.3.0] - 2026-06-29

### 新增
- **火山引擎 Coding Plan provider(`volcengine`)**:OpenAI 兼容直连 `https://ark.cn-beijing.volces.com/api/coding/v3`,模型沿用 `deepseek-v4-pro`/`deepseek-v4-flash`(与官方一致),协议层零改动。新增 `ARK_API_KEY`(+ `ARK_BASE_URL`/`ARK_MODEL`)env 源,优先级 `DEEPSEEK_API_KEY` > `ARK_API_KEY` > 激活 profile;来源始终显式呈现。校验探针按 provider 选(coding 路径无 `/models` → 用最小 `chat/completions` 探针)。
- **中英双语界面(i18n)**:启动按系统 locale 检测语言(`DAO_LANG` > `~/.dao/settings.json` 的 `lang` > 系统 `LC_*`/`LANG`,检测不到默认英文)。覆盖**首启 onboarding / 目录信任 / 凭证报错**以及**主循环 UI**——权限模式、状态栏、运行时提示、`/help` 命令表(49 条)、工具标签与通知、`.codeds→.dao` 迁移提示。两套扁平字典 + `zh/en 键集对称`结构护栏。**模型输出语言不变**(仍跟随用户消息);道家名句/太极保留中文作为品牌。
- **道家 onboarding 重做**:首启从 readline 文本两步改为「欢迎屏即配置」的连续 Ink 流——太极/朱印 banner 下原地走 ① 语言 ② Provider(DeepSeek/火山) ③ 粘贴并校验 key ④ 目录信任,配完输入框激活。交互路径**彻底不创建 readline**(规避 readline/Ink 的 stdin 冲突);非交互/headless 保留文本兜底。

### 变更
- `Provider` 抽象与 `DEFAULTS` 扩入 `volcengine`;凭证校验 `validateCredential` 增 `provider` 参数。
- 主循环 UI 文案统一走 `t(key)`,语言选定即时切;`write_file` 结果详情合成行数,不再回显工具层中文。

### 工程
- 子项目 C/B/A + i18n 主循环全程 TDD + 子代理逐任务两段式 review + 终审;设计/计划文档落 `docs/design/`。
- 已知 follow-up:工具层(`tools/`)结果文案 i18n;C 完整实测 gate(对话/flash/计费)。

## [0.2.0] - 2026-06-25

### 新增
- **统一反思器(回合末一个 fork)**:每个用户回合末跑一个复用主前缀热缓存的 fork,同时【反思进展】与【抽取记忆】。`advisory` 产出门控——在轨就不注入(消灭"在轨,继续"噪音),有问题(打转/跑偏/攻错层)才 append-only 注入下一回合;记忆经语义合并落盘。**自适应节奏**:默认每回合,连续"安静"回退至多 3 回合,一有产出立刻回到每回合(`DAO_REFLECT_MAX_INTERVAL` / `DAO_REFLECT_EVERY=1`)。
- **`/audit reflect`**:汇总 N 回合里跑/跳几次、advisory 几次、记忆新增/合并、当前节奏。
- **开关**:`DAO_NO_MEMORY=1`(禁注入+禁反思记忆,对照用)、`DAO_DEBUG_REFLECT=1`(每回合打 `[reflect]` 决策)、`DAO_REFLECT_SYNC=1`(反思同步完成再继续)。

### 变更
- **记忆系统重构**:记忆加 `title` 字段(≤1 行概要,既展示又派生文件名);**彻底移除字符相似度**——去重改为精确键(同 `slug(title)` 覆盖),"意思相同但标题不同"的语义合并交反思器 `mergeInto`(模型在抽取的同一次调用里,对照全部已有标题判定);召回改为 title 索引 + `memory_read` 关键词匹配;记忆数 < 50 时全量整句注入、跳索引层。
- **反思架构归并**:原"独立蒸馏 + reply-challenger"合入回合末反思器;轮内卡住/长任务漂移仍由 `assessTurn`(工具轮级:连续失败→挑战者、长任务每 3 轮→纠偏者)细粒度兜。
- **轮内主动压缩**:长回合在工具轮之间逼近上限即压,防中途撞上下文上限(此前仅回合末/反应式)。

### 修复
- **后台子代理结果回灌**:headless / `--goal` 路径下,后台子代理完成结果在 loop 回合边界正确回灌主对话(补全实现)。

### 工程
- 设计定稿 + 真模型实证记录 + 架构文档(`docs/`),「有记忆 vs 无记忆」演示 gif;能力实证案例类目。
- 删除 `similarity.ts` / `reply_challenge.ts` / `adjudicate.ts` / `capture_policy.ts` 等已被取代的模块。

## [0.1.20] - 2026-06-21

### 修复
- **单轮长任务也能压缩**:压缩/microcompact 原按 user 轮切,一次性/`--goal` 自主任务只有 1 个 user 轮 → 压缩永不触发、逼近上限会撞墙;现 microcompact 在 user 轮稀少时 fallback 按工具周期切、清旧的可重现工具结果。压缩信号也改按 token 量判断(非消息条数)。

### 变更
- **纠偏者默认开启**:`DAO_REFOCUS_EVERY` 默认 0→**3**(仅长任务下生效),即 `--goal` 长任务每 3 轮自动复核方向、防 scope 蔓延/镀金;显式设 `DAO_REFOCUS_EVERY=0` 可关。
- **挑战者触发完善**:① 失败即算卡(改文件不再赦免"假进展",治"乱改一通错误还在");② 新增"用户重提同一问题"异步触发审视者——免费文本相似度门(`DAO_CHALLENGE_REPEAT_SIM` 默认 0.1,`=0` 关)命中才 fork 挑战者,**不阻塞主流程**、结论回合边界注入,本回合内尽量接住。仅交互式生效。

## [0.1.14] - 2026-06-20

首个公开发布;以下为自 MVP(0.1.2)起的累积变更。

### 新增
- **profile 凭证体系**:多 key / 多 provider 就绪,交互式 `/account` 选择器,`/login`·`/logout` 统一 onboarding。
- **技能体系**:内置核心技能扩到 5 个(simplify / debugging / tdd / planning / code-review),对齐 writing-skills 写作标准;可单个或批量 `/skills` 开关,外来技能首次加载按用途自动转换工具名/模型档并缓存。
- **长任务稳健**:流式→非流式降级、反应式压缩(上下文超限自动压缩重试)、压缩降级阶梯 + 熔断、模型回退、advisor 空转/临近上限提醒、增量压缩、真实 token 触发压缩。
- **错误恢复**:`max_output_tokens` 截断续写补全、`Retry-After` honoring、背景查询 529 不重试(防并行子代理级联)。
- **安全纵深**:危险命令黑名单、敏感目标 bypass-immune、Unicode 消毒、秘密扫描、子进程 env 脱敏、SSRF 防护、目录信任(`dao trust`)、审计日志、可选 OS 沙箱(`DAO_SANDBOX`)与系统钥匙串(`DAO_USE_KEYCHAIN`)。
- **成本**:人民币计费(按模型分价)+ 可选预算提醒;`explore` 子代理与 coordinator 研究阶段走 flash 省成本。
- **能力**:`/goal <目标>` 一键长任务、`verify_done`/DoD 验收、todo 穿越压缩、OS crontab 定时调度、fork 子代理(复用前缀缓存)、MCP 崩溃自动重连、桌面通知 + 防休眠、启动更新检查、Lite-Log 秒列 `/resume`、插件多组件(commands/agents/hooks)、编辑后诊断回灌(`DAO_DIAGNOSTICS`)。

### 变更
- `/task` 改名 `/goal`(`/task` 保留为别名),`/goal <目标>` 直接开跑。
- 模式图标改单色单宽字形(∞/⊙/❖/※/◇/✎)。
- 「其他(自己输入)」选项改为内联输入行(灰色提示 + 聚焦即可打字)。
- 缓存命中骤降埋点 + 归因(`--verbose`)。

### 工程
- 开源准备:SECURITY / CONTRIBUTING / CODE_OF_CONDUCT / CHANGELOG / issue·PR 模板 / ESLint + CI lint / dependabot。

## [0.1.2]
- MVP:Ink TUI、流式 + 工具 + 审批、ESC 打断、三层持久记忆、prompt-cache 感知、技能/插件/MCP 扩展、会话持久化与 `/resume`。
