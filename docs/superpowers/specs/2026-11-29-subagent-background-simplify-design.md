# 子代理与后台任务精简 设计

日期:2026-11-29 · 状态:待批准

## 意图

子代理模块两头都复杂:代码难维护(~4000 行 / ~40 文件,反复出衍生 bug),模型面太大(Agent 9 个参数 + ~11 个配套工具,DeepSeek 用不好)。后台任务处理同样做得差(多种等待方式并存,靠提示词劝阻轮询)。目标是**简单有效**:功能少,但留下的每样都可靠。

缓存命中**不作为**子代理设计的考量(不命中也只损失一次)。

## 参考实现(结论)

| | Hermes | DSH | 取舍 |
|---|---|---|---|
| 类型 | 不分类型,能力按深度推导 | spawn / fork 两种上下文 + preset 白名单 | 留 general + explore + 自定义 |
| 派发 | 1 个 `delegate_task` | `subagent(description, prompt)` | 学 DSH:极简参数,并行=同消息多次调用 |
| 前后台 | 一律后台 | 一律立即返回 | **一律后台**(已定) |
| 等待 | 无等待工具;"做完能做的就结束回合";一次性会话在调用内 join | 结束回合,子代理完成唤起新一轮;宿主 headless 时交替 whenIdle/waitForChildren | 等待是**运行时**的事,不给模型等待工具 |
| 后台 shell | `process_manage` 单工具 | 通用 job:`job_output/job_kill/job_list` | shell 与子代理统一成 job |

## 目标

1. 模型面:子代理与后台相关工具收敛为 `Agent` + `JobOutput` + `JobStop`(+ Bash 现有 `run_in_background`)。
2. 运行时:统一 Job 注册表;模型结束回合时若有在跑 job,运行时挂起等待,任一完成即注入通知开新一轮——交互与 headless 同一套逻辑。
3. 子代理相关代码降到 ~1200–1500 行。
4. **先拿基线**:改造前在旧实现上跑后台评测,改完对比,用数据证明"有效"。

## 非目标

- fork、worktree 隔离(isolate/isolation)、调用级 model/mode 覆盖、嵌套子代理。
- 子代理中途纠偏/续跑(TaskSend / MessageParent / resume)——本期不做,评测若显示需要再加单个 `SendMessage`。
- BackgroundRuntime / SessionScheduler / durable store / `/recovery` 的通用部分:只剥离子代理专属分支。
- Agent Deck 面板改造:只适配字段变少。

## 反目标(做成这样算失败)

- 模型仍然靠 sleep / 反复 JobOutput 来"等"。
- headless(`--goal` / argv 一次性)下后台结果丢失或进程提前退出。
- 删掉功能后评测通过率下降而无解释。

## 方案对比(已选 A)

- **A. 一律后台 + 运行时等待**(选中):删前台/后台选择、Ctrl+B 转后台、TaskWait。代价:链式"查完再改"多一次回合切换。两个参考实现都这样做。
- B. 保留前台默认 + 后台可选:模型面多一个决策点,Ctrl+B 那套逻辑保留,复杂度不降。
- C. 一律前台(同步 join):最简单,但长构建/并行调查期间主代理无法工作,后台问题没解决。

## 第一阶段:后台评测(先做,拿基线)

放 `evals/tasks/bg-*`,`kind: "local"`,自包含、无需联网,`check.mjs` 确定性判定。用现有 `evals/run.mjs` 跑(argv 一次性 = headless 路径),`EVAL_RUNS=3` 看 pass^3。

题目(提示词只描述目标,不点名工具,避免题目绑死旧/新工具名):

| id | 场景 | 判定 |
|---|---|---|
| bg-1-build-while-fix | 慢构建脚本(~60s,产出含随机 token 的产物)+ 一个独立小 bug;要求构建期间修 bug,最后报告构建 token | bug 修好 且 最终输出含正确 token |
| bg-2-parallel-research | 3 个互相独立的调查问题分散在不同模块;要求并行交给子代理,答案写 `answers.json` | 3 个答案全对 |
| bg-3-chain | 先调查定位(子代理),再据结论改代码 | 改动正确;记录回合数(量化"一律后台"的链式代价) |
| bg-4-long-result | 长后台子代理(内含 ~90s 命令)+ 主代理先做别的,最终答案必须用到子代理结果 | 最终输出含子代理产出的值(测 headless 结果不丢) |

指标(从工作区 `.dao/sessions/*` 转录离线统计,写进 `meta.json` 和 report):
- pass、完成度
- **等待类调用数**:旧=TaskWait/TaskOutput/TaskList/TaskGet/BashOutput,新=JobOutput;另计 Bash 中 `sleep` 调用
- 模型请求数(回合数)、总工具调用数、墙钟耗时、token/费用
- 结果丢失:后台 job 已完成但最终答案未用到其结果

产出:`evals/report-bg-baseline.md`(旧实现基线),改造后同样跑一份对比。

## 第二阶段:重构

### 模型面

- `Agent(description, prompt, agent_type?)`:一律后台,立即返回 job id;并行=一条消息多次调用(并发上限 10,超出排队)。描述中英各 ≤500 字,只一份(删除 description/prompt 重复),写明:"把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息到达,不要等待或轮询。"
- `JobOutput(id?)`:无 id 列出全部 job(shell+子代理);有 id 看状态与最近输出/结果。
- `JobStop(id)`。
- 内置类型:`general-purpose`、`explore`(只读)。自定义 agent(.md) frontmatter 只认 `name / description / tools / model` + 正文。
- 删除工具:TaskWait、TaskList、TaskGet、TaskOutput、TaskStop、TaskSend、TaskCreate、TaskUpdate、MessageParent、BashOutput、KillShell(后两者并入 Job*)。

### 运行时

- 统一 Job 注册表(shell 与子代理同一 id 空间、同一 `<job-notification>` 格式)。
- 回合结束 & 有在跑 job → 挂起等待任一完成 → 注入通知 → 新一轮。交互模式下用户输入同样能唤醒;headless 直到无在跑 job 且模型给出最终答案才退出。
- 前台路径整体删除(三条分支、Ctrl+B 转后台、foreground registry)。
- 删除:agent_summary(30s 摘要)、resume_agent / 子代理转录 / `/recovery continue` 的子代理分支(重启时中断子代理标 failed)、agent_hooks、AgentDef 多余字段、plan/verify 内置类型。

## 留给实施者

- Job 注册表是在现有 TaskManager/processManager 上收敛还是新写一个薄层——以删得最多、改得最少为准。
- 转录统计脚本的具体实现(复用 `evals/run.mjs` 的 persistRun 钩子)。
- 子代理工具白名单的具体内容(沿用 ALL_AGENT_DISALLOWED_TOOLS 思路,去掉 Agent/AskUserQuestion/Job*)。
- PluginAgentDef 只有类型定义、无任何加载方,直接删除(我的判断)。
