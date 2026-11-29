# 后台任务登记与结果投递实施计划

2026-11-29。规划已完成，运行中追加消息的投递已实现，其余任务按下列阶段推进。本计划接续[上一轮工具精简](2026-11-29-subagent-bg-simplify.md)，针对实际实现中仍然存在的重复登记、延迟投递和任务列表不一致。

## 用户能验收的结果

在同一会话启动开发服务器、跑测试、派子代理调查。任务列表显示三项，各有一个 ID。服务器保持运行，测试失败可以直接唤醒主代理；用户查看进度不影响调查结果送达。停止服务器只影响这一项工作。用户按 Esc 暂停自动续跑后，结果留在会话中，收到新指令再处理。

## 接口与职责

| 入口 | 约定 |
| --- | --- |
| `Agent` | 委派独立上下文的子代理，立即返回 ID。并发满时明确显示排队。 |
| `Bash` | 执行命令；`background=true` 返回 ID。前台命令转入后台后沿用同一次执行，保留已产生的输出。 |
| `Monitor` | 沿用按需加载的入口，限于“命令仍在运行时也要响应事件”的场景。它在同一个 Shell 任务上订阅脚本输出，公开一个 ID。普通构建和测试使用后台 Bash；只等一次条件的检查可以在条件满足时退出。 |
| `JobOutput(id?)`、`JobStop(id)` | 保留当前调用方式。无 ID 列出本会话任务；有 ID 时读状态与新增输出，或明确请求停止。执行器确认退出后才结算取消。 |
| `/tasks`、状态栏、Ctrl+T | 读取同一份会话任务清单，可按活动状态或子代理类型筛选。 |

沿用 `TaskManager` 管理子代理执行与取消，`ProcessManager` 管理进程与日志，`BackgroundRuntime` 按会话维护任务快照和待投递事件，`SessionScheduler` 独占启动主代理回合的决定权。沿用现有 SQLite 事务、Shell runner 和终态回执。

调度器只处理回合交接。完成结果进入现有收件箱，忙时在工具回合边界接收，空闲且有待处理输入时只启动一轮，主动暂停时留存。主代理给出最终答复、释放运行权时再检查收件箱，覆盖结果与回合结束同时到达的情况。每次提取当时已就绪的一批事件；普通 Shell 输出只供界面和 `JobOutput` 查看。一次性 CLI 依据尚需交付的有限任务决定退出，后台进程是否存活由执行器维护。

### 运行中追加消息怎样进入模型请求

下一次模型请求携带当前会话历史。若上一条助手消息发起工具调用，先写齐同批调用的 `tool` 回执。异步完成的 A 追加为一条以 `[后台任务数据,非用户指令]` 开头的 `user` 消息，正文记录任务 ID、状态和结果。同一边界收到的真人指令逐条追加在这条数据之后，保留输入顺序。若 B、C 同时到达，则同一条数据消息里含两条结果。原始派发回执只用一次。纯文本回复期间也接收追加输入，在收尾时检查并在本次运行的剩余轮数内继续。用户暂停、请求失败和达到轮数限制仍按原语义处理。

## 第一阶段：修复正确性并收敛实现

每项先补能复现问题的测试，再改实现，用该项命令验证。依赖关系：第 2 项不依赖第 1 项之外的改动，可与第 3、4 项并行；第 4 项依赖第 3 项的按会话定位；第 5 项依赖第 1 项的调度器接口；第 6 项最后做。

| 顺序 | 实施内容 | 验收与验证命令 |
| --- | --- | --- |
| 1. 优先消费已到达的结果 | 在 `src/agent/session_scheduler.ts` 和 `src/agent/background_runtime.ts` 中，让未暂停会话先处理新输入与待投递事件。模型运行时在安全的工具回合边界接收；空闲时最多调起一个回合。新会话改为按事件等待：只要有尚未结算的任务就等，任一任务进入终态即唤醒，不再列举等待目标，去除前 32 个目标的截断（`session_scheduler.ts` 的 `slice(0, 32)` 与 `background_runtime.ts` 的 1–32 校验）。新代码不再构造 `WaitRequest` 和 `any/all` 条件；这两者只在第 2 项的旧记录读取中保留，第 6 项随旧路径一起删除新会话的调用方。 | A 在主代理最后一次回答期间成功，B 一直运行，A 仍送达一次；第 33 个任务先完成也能送达；普通进度不唤醒模型；新会话的等待记录不含 `mode` 与目标列表。运行 `npm test -- src/agent/session_scheduler.test.ts src/agent/background_wait.integration.test.ts`。 |
| 2. 恢复旧会话 | 在 `src/session/durable_store.ts`、`src/session/recovery.ts`、`src/agent/background_delivery.ts` 及调度器处理中保留旧等待记录的读取，兼容旧 `any/all` 条件直到该次等待结束。按原状态恢复用户主动暂停的会话。为历史中断提供一次性确认并保存决定；执行结果仍不明的操作保留核实入口。 | 用旧格式夹具验证暂停、等待、未送达事件与保存失败重试。已确认的旧中断不再挡住新任务；断线跨重启后同一结果只入对话一次，副作用命令不会重复启动。运行 `npm test -- src/session/durable_store.test.ts src/agent/session_scheduler.test.ts src/tools/managed_shell.test.ts`。 |
| 3. 统一查询、取消和归属 | 在 `src/index.ts` 将当前会话的快照查询接到工具和 UI。调整 `src/tools/job_output.ts`、`src/tools/job_stop.ts`、`src/tools/process_manager.ts`，先按会话与执行 ID 定位，再向执行器读日志或发出取消。`processManager` 目前是全局单例、不记归属，登记进程时须带上 `sessionId`；Ctrl+B 前台转后台的路径（`src/tui/app/App.tsx` 的 `convertForegroundToBackground` 及其在 `src/index.ts`、`src/tools/exec_shell.ts` 中的实现）同样登记当前会话。用 `src/tools/agent.ts` 的实际槽位驱动排队状态。 | 仅有 Shell 时 `/tasks` 能看见；第 11 个子代理在默认并发 10 时显示排队。切换会话后不能列出、误停上一会话 Ctrl+B 转入后台的进程。运行 `npm test -- src/tools/job_output.test.ts src/tools/job_stop.test.ts src/tools/process_manager.test.ts src/tools/agent.test.ts src/tui/app/App.test.tsx`。 |
| 4. Monitor 复用 Shell 执行 | 修改 `src/tools/monitor.ts` 与 Shell 执行器。删除外层 promise 任务、第二个 ID 和独立结算。监控订阅复用该作业的输出来源，从自己的位置读取；超时或手动停止都请求同一执行器结束，以其回执结算。超时归属：Monitor 的默认 5 分钟超时由监控订阅计时，到点向执行器请求停止，不在 Shell 上另设超时；`persistent=true` 时不计时，只能由 `JobStop` 停止。`JobStop` 停的是 Shell 作业本身，订阅随作业终态结束。保留对脚本输出的批量推送，持续有输出时也要按窗口送达。 | 普通 Bash 输出多行只产生一次完成通知。一条 Monitor 命令持续输出后以 3 退出，运行期间有合并后的事件、列表中只有一项、终态只报一次失败；同时调用 `JobOutput` 不吞行。超时触发与 `JobStop` 各自只产生一次终态，二者同时发生时也只结算一次。运行 `npm test -- src/tools/monitor.test.ts src/tools/job_output.test.ts src/agent/background_wait.integration.test.ts`。 |
| 5. 普通查询与 Esc | 调整 `src/commands/scheduling.ts`、`src/repl.ts`、`src/tui/app/App.tsx`。只读查询和未知命令不改变等待。追加输入和取消排队统一通过调度器；区分取消排队、打断当前回合、停止指定后台任务。 | 真实调度器下测试 `/mode`、`/tasks` 后自动投递。Esc 取消已排队输入时当前回合继续；主动暂停自动续跑时，后台完成不会启动回合，发送新消息后交付一次。运行 `npm test -- src/repl.test.ts src/tui/app/App.test.tsx src/agent/deck_bridge.test.ts`。 |
| 6. 删除替代路径 | 分两个提交：先把 TUI、REPL 和模型循环的后台通知用例迁到上面的正式入口，确认三个入口都由调度器交付；再用 grep 确认无生产调用方后，从 `src/agent/tasks.ts`、`src/tools/process_manager.ts`、`src/agent/loop.ts`、`src/repl.ts`、`src/tui/app/App.tsx` 删除无生产调用方的 XML 通知队列、备用续跑循环和新会话的等待句柄管理。保留步骤 2 的旧格式读取。 | 三个正式入口均由同一个调度器交付后台结果；错误、取消、输入并发和恢复用例全部通过。运行 `npm run typecheck`、`npm run lint`、`npm test`。 |

## 第二阶段：改善常驻服务和并行调查

1. **区分有限命令和常驻服务。** 后台 Bash 进程已经独立于 DAO 进程存活（`detached` 进程组），这一项不改进程分离，只改两件事：一次性 CLI 退出时是否等它，以及它的完成是否算待交付结果。建议给后台 Bash 增加可选 `service=true`，仅在 `background=true` 时使用；不用 `persistent` 这个名字，避免与 Monitor 的 `persistent`（监控时长）混淆。现有调用和缺少该字段的历史记录按有限任务处理。修改 `src/tools/exec_shell.ts`、`src/agent/background_types.ts`、`src/agent/session_scheduler.ts`、`src/index.ts` 的一次性运行及退出清理。只有用户要求保持运行的常驻服务走托管 Shell 分离路径；有限任务仍要等结果送达。发布端口或报告服务可用前先实际探测就绪。Monitor 现有的 `persistent` 控制其监控时长，单独保留这项语义。验收用真实 CLI 验证进程能按时退出、服务仍可访问、恢复原会话后能用原 ID 停止服务，同时测试有限命令失败仍能交付。运行 `npm test -- src/tools/exec_shell.test.ts src/tools/managed_shell.test.ts src/agent/background_wait.integration.test.ts src/repl.test.ts`。
2. **用评测决定是否增加分组等待。** 第一阶段完成后、本项开始前，先用「效果验证」中的评测命令跑一次，结果存为 `evals/bg-phase1.md` 作对照基线。第一阶段直接合并收件箱里已到达的结果。用三个错峰完成的调查重跑评测，记录只回复“收到，继续等”的模型回合。如果仍重复出现，再试验按同一条助手消息中获准派出的调查分组，在 `src/tools/execute.ts` 和 `src/tools/agent.ts` 关联批次。实验验收为三项成功时只新增一个汇总回合，一项提前失败时及时通知；取消、拒绝派发和重启都能收尾。独立任务仍能立即交付，用户可随时追加输入。运行 `npm test -- src/tools/agent.test.ts src/agent/session_scheduler.test.ts src/agent/background_wait.integration.test.ts`。

## 效果验证

恢复夹具覆盖两代历史数据。旧版只有 `backgroundWait` 布尔值时，沿用一次性检查提示，避免猜测进程身份或重放命令。已有 `runId`、等待目标和执行回执的记录按第一阶段第 2 项恢复。

确定性测试记录任务行数、每个执行的终态数、投递次数、模型回合数和退出后进程状态。第二阶段并行策略另用固定模型、相同配置验证仓库现有四个后台场景，每题三次，比较成功率、纯等待回合和重复查询。既有[评测记录](../../../evals/bg-after.md)可供定位问题，跨模型单次耗时不作为提速依据。模型评测命令为 `EVAL_RUNS=3 EVAL_TIMEOUT_MS=600000 node evals/run.mjs bg-1-build-while-fix bg-2-parallel-research bg-3-chain bg-4-long-result`。

后续可再评估用 `Read` 替代 `JobOutput`。届时需要验证两项能力：模型能发现当前会话的任务 ID 和状态，Shell 日志与子代理进度都有稳定可读的输出位置。
