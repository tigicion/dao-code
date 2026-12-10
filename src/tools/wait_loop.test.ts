import { describe, it, expect, afterEach } from "vitest";
import { isPollingLoop } from "./wait_loop.js";
import { execShellTool } from "./exec_shell.js";
import { processManager } from "./process_manager.js";
import { createTaskManager } from "../agent/tasks.js";

afterEach(() => processManager.reset());

describe("isPollingLoop", () => {
  it.each([
    "i=0; while [ ! -s dist/token.txt ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done",
    "until curl -s localhost:8080; do sleep 2; done",
    "for i in $(seq 1 30); do test -f out.txt && break; sleep 1; done",
    "while true; do\n  sleep 0.5\ndone",
  ])("识别循环里带 sleep 的等待:%s", (cmd) => expect(isPollingLoop(cmd)).toBe(true));
  it.each([
    "sleep 5",
    "npm test",
    "for f in *.ts; do echo $f; done",
    "echo 'while sleep 1' > notes.txt",
  ])("不是轮询循环:%s", (cmd) => expect(isPollingLoop(cmd)).toBe(false));
});

describe("Bash 前台轮询遇到后台任务完成时提前结束", () => {
  const LOOP = "i=0; while [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done; echo loop-finished";

  it("有后台任务在跑,它一完成就中止轮询并说明结果会作为新消息送达", async () => {
    const tm = createTaskManager();
    tm.launch("构建", () => new Promise((r) => setTimeout(() => r("ok"), 400)));
    const t0 = Date.now();
    const out = await execShellTool.handler({ command: LOOP }, { workspaceRoot: process.cwd(), taskManager: tm });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(out).toContain("轮询已提前结束");
    expect(out).toContain("构建");
    expect(out).not.toContain("loop-finished");
  }, 10_000);

  it("后台 shell 完成同样会提前结束轮询", async () => {
    processManager.start("sleep 0.4", process.cwd());
    const out = await execShellTool.handler({ command: LOOP }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("轮询已提前结束");
  }, 10_000);

  it("没有后台任务时轮询照常跑完(如等服务就绪)", async () => {
    const out = await execShellTool.handler({ command: "i=0; while [ $i -lt 2 ]; do sleep 0.2; i=$((i+1)); done; echo ready" }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("ready");
    expect(out).not.toContain("轮询已提前结束");
  });

  it("子代理(subagentDepth>=1)的轮询不受其他任务完成影响", async () => {
    const tm = createTaskManager();
    tm.launch("别的任务", () => new Promise((r) => setTimeout(() => r("ok"), 100)));
    const out = await execShellTool.handler({ command: "i=0; while [ $i -lt 3 ]; do sleep 0.2; i=$((i+1)); done; echo sub-done" }, { workspaceRoot: process.cwd(), taskManager: tm, subagentDepth: 1 });
    expect(out).toContain("sub-done");
  }, 10_000);
});
