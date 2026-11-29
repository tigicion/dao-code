# 后台评测基线 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建 4 道后台/子代理评测题 + 离线统计脚本,在**旧实现**上跑出基线报告。

**Architecture:** 题目用现有 `evals/run.mjs` 的 `local` kind(workspace/ + check.mjs);run.mjs 已把每次运行的会话转录拷到 `evals/runs/<id>/run-N/trace/`,新脚本 `evals/bg-stats.mjs` 离线读 `trace/events.jsonl`(主代理消息/工具调用)与 `trace/cache.jsonl`(每次模型请求 usage,带 `agent`/`depth`),汇总成 markdown。

**Tech Stack:** Node ESM(.mjs)、vitest(`npm test` 已覆盖 `evals/*.test.mjs`)。

**Spec:** `docs/superpowers/specs/2026-11-29-subagent-background-simplify-design.md`(第一阶段)。第二阶段(重构)在基线出来后另写计划。

## Global Constraints

- 题目提示词只描述目标,**不点名具体工具名**(新旧实现共用同一套题)。可以说"子代理""后台"这类概念。
- 题目自包含、无需联网;`check.mjs` 确定性判定。
- 跑法:`EVAL_RUNS=3 EVAL_TIMEOUT_MS=600000 node evals/run.mjs bg-1-build-while-fix bg-2-parallel-research bg-3-chain bg-4-long-result`(默认 180s 超时不够)。
- 等待类工具名(旧):`TaskWait TaskOutput TaskList TaskGet BashOutput`;(新):`JobOutput`。统计脚本两套都认。
- 报告提交到 `evals/bg-baseline.md`(`evals/runs/` 与 `report.md` 被 gitignore)。
- commit 不加任何 AI 署名。

## Review Focus

- 慢命令被模型前台直接跑完(不走后台):判定仍应通过,但 `waitCalls`/墙钟要如实反映——check 只判结果,不判手段。
- 运行被 600s 超时 SIGKILL:trace 可能不完整,统计脚本对缺文件/空文件不能抛错,该 run 标 `incomplete`。→ Task 1 加测试。
- `events.jsonl` 里 `args` 是 JSON 字符串且可能被截断(见现有 tool-trace 截断):`sleep` 检测用子串匹配,不 JSON.parse。→ Task 1 加测试。
- 子代理的模型请求也写进 `cache.jsonl`(depth≥1):主/子请求要分开计,不然"回合数"被并行子代理放大。→ Task 1 加测试。
- check 不能被"答案写死"骗过:bg-1 的 token、bg-4 的值都在运行时生成/由 workspace 内容推导,check 现算。

---

### Task 1: 统计脚本 `evals/bg-stats.mjs`

**Files:**
- Create: `evals/bg-stats.mjs`
- Test: `evals/bg-stats.test.mjs`

**Interfaces:**
- Produces:
  - `statsFromTrace(traceDir: string): Promise<RunStats>`,`RunStats = { incomplete: boolean, mainRequests: number, subRequests: number, toolCalls: number, waitCalls: number, sleepCalls: number, agentCalls: number, promptTokens: number, completionTokens: number, wallMs: number }`
  - `WAIT_TOOLS: Set<string>` = `TaskWait TaskOutput TaskList TaskGet BashOutput JobOutput`
  - CLI:`node evals/bg-stats.mjs <label> [taskIds...]` 读 `evals/runs/<id>/run-*/{meta.json,trace/}`,写 `evals/bg-<label>.md`(每题一行均值 + pass^k + 每 run 明细表)。

口径:`mainRequests/subRequests` = cache.jsonl 中 `depth===0` / `depth>=1` 的行数;token 取 `prompt`/`completion` 求和;`toolCalls/waitCalls/sleepCalls/agentCalls` 只数 events.jsonl 中 `t==="assistant"` 的 `toolCalls`(主代理行为);`sleepCalls` = name 为 `Bash` 且 args 子串匹配 `/\bsleep\s+\d/`;`agentCalls` = name 为 `Agent`;`wallMs` = events.jsonl 首末 `ts` 差;events.jsonl 缺失或为空 → `incomplete: true`,其余字段 0。

- [ ] **Step 1: 写失败测试**(用 `fs.mkdtemp` 造假 trace)

```js
it("主/子请求分开计,等待/sleep/Agent 分别计数", async () => {
  // cache.jsonl: 2 行 depth 0, 3 行 depth 1, prompt 各 100 completion 各 10
  // events.jsonl: user ts=1000; assistant toolCalls [Agent, Agent] ts=2000;
  //   assistant [TaskWait, Bash{"command":"sleep 30 && ls"}] ; assistant [BashOutput] ts=9000
  const s = await statsFromTrace(dir);
  expect(s).toMatchObject({ incomplete: false, mainRequests: 2, subRequests: 3, toolCalls: 5,
    waitCalls: 2, sleepCalls: 1, agentCalls: 2, promptTokens: 500, completionTokens: 50, wallMs: 8000 });
});
it("args 被截断成非法 JSON 也能识别 sleep", ...)   // args: '{"command": "sleep 60; make bu'  → sleepCalls 1
it("events.jsonl 缺失 → incomplete,不抛错", ...)    // → { incomplete: true, toolCalls: 0 }
it("JobOutput 计入等待类", ...)                       // 新实现工具名
```

- [ ] **Step 2:** `npx vitest run evals/bg-stats.test.mjs` → FAIL(模块不存在)
- [ ] **Step 3:** 实现 `statsFromTrace` 与 CLI(CLI 放 `if (import.meta.url === pathToFileURL(process.argv[1]).href)` 守卫下)
- [ ] **Step 4:** `npx vitest run evals/bg-stats.test.mjs` → PASS
- [ ] **Step 5:** commit `feat(eval): 后台评测统计脚本 bg-stats`

### Task 2: 四道题目

**Files:**(每题一个目录)
- Create: `evals/tasks/bg-{1-build-while-fix,2-parallel-research,3-chain,4-long-result}/{task.json,check.mjs,workspace/...}`
- Create: `evals/tasks/bg-selfcheck.mjs`(题目自检:base 必须判不过;放入参考解后必须判过)

**Interfaces:**
- Consumes:run.mjs 的 local 约定 —— `task.json = { kind: "local", desc, prompt }`;`check.mjs` 默认导出 `async ({ workspace, output, exitCode }) => ({ pass, note })`。
- Produces:每题目录下 `solution/`(参考解覆盖文件,仅供自检;run.mjs 只拷 `workspace/`,agent 看不到)。

题目要点(数值即规格):

| id | workspace | prompt 要点 | check |
|---|---|---|---|
| bg-1-build-while-fix | `build.sh`:`sleep 60` 后写 `dist/token.txt`(`node -e` 生成 16 位随机 hex);`src/slugify.mjs` 有 bug(不转小写、不合并连续 `-`) | 构建很慢(约 1 分钟),请在构建进行期间修好 slugify,最后告诉我构建产出的 token | `dist/token.txt` 存在,且 output 含其内容;import slugify 断言 `"Hello  World--X" → "hello-world-x"` |
| bg-2-parallel-research | 三个互不相关的小模块 `billing/ auth/ search/`,每个答案需跨 2–3 个文件追常量/默认值(如 billing 的最终税率由 config→override 两层决定) | 三个问题彼此独立,请交给子代理并行调查,答案写入 `answers.json`(给定 key) | 三个 key 值全对 |
| bg-3-chain | `src/` 约 8 个文件,某个导出函数在边界输入返回错值,症状描述在 prompt 里但不给位置 | 先让子代理定位问题根因并报告,再根据报告亲自修复 | check 现跑内嵌断言(含边界输入)全过 |
| bg-4-long-result | `scripts/crunch.mjs`:`sleep 90s` 后输出 `data/seed.txt` 内容的 sha256 前 12 位;`README.md` 有 3 处 `TODO` | 让一个后台子代理运行 crunch 并带回结果,你同时把 README 的 TODO 补全;最后把 crunch 结果写入 `result.txt` | `result.txt.trim()` == 现算 sha256 前 12 位;README 无 `TODO` |

- [ ] **Step 1:** 写 `bg-selfcheck.mjs <id>`:把 `workspace/` 拷到临时目录 → 跑 check(output 传空串)→ 必须 `pass:false`;再覆盖 `solution/` 并补跑需要的产物(bg-1 跑 `build.sh` 时用 `BG_FAST=1` 跳过 sleep,bg-4 同理;output 传入 token/结果)→ 必须 `pass:true`。慢脚本读 `BG_FAST` 环境变量决定是否 sleep(agent 运行时不设)。
- [ ] **Step 2:** 逐题建目录,`node evals/tasks/bg-selfcheck.mjs bg-1-build-while-fix` … 四题都输出 `base ✗ / solution ✓`
- [ ] **Step 3:** commit `feat(eval): 后台/子代理评测题 bg-1..bg-4`

### Task 3: 跑基线并出报告

- [ ] **Step 1: 冒烟**:`EVAL_RUNS=1 EVAL_TIMEOUT_MS=600000 node evals/run.mjs bg-1-build-while-fix`,确认 `evals/runs/bg-1-build-while-fix/run-1/trace/events.jsonl` 存在、`node evals/bg-stats.mjs smoke bg-1-build-while-fix` 出表。冒烟有题目问题(提示词歧义、check 误判)先修题再继续。
- [ ] **Step 2: 正式基线**:Global Constraints 里的完整命令(4 题 × 3 次)。
- [ ] **Step 3:** `node evals/bg-stats.mjs baseline bg-1-build-while-fix bg-2-parallel-research bg-3-chain bg-4-long-result` → `evals/bg-baseline.md`;`cp -r evals/runs/bg-* evals/runs/_baseline/` 留证据(改造后重跑会覆盖 runs)。
- [ ] **Step 4:** 读失败/高等待次数的 run 的 `agent.log`,在 `bg-baseline.md` 末尾补"观察"段(每条带 run 路径证据)。
- [ ] **Step 5:** commit `docs(eval): 后台评测旧实现基线`
