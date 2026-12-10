import { describe, it, expect, afterEach } from "vitest";
import { jobStopTool } from "./job_stop.js";
import { processManager } from "./process_manager.js";
import { createTaskManager } from "../agent/tasks.js";

afterEach(() => processManager.reset());

async function waitFor(pred: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("JobStop", () => {
  it("agent id 路由到 taskManager.cancel", async () => {
    const tm = createTaskManager();
    const bg = tm.registerAsyncAgent({ agentId: "agent-s1", description: "d" });
    const out = await jobStopTool.handler({ id: "agent-s1" }, { workspaceRoot: process.cwd(), taskManager: tm });
    expect(bg.abortController.signal.aborted).toBe(true);
    expect(out).toContain("agent-s1");
  });

  it("proc id 路由到 processManager.kill", async () => {
    const id = processManager.start("sleep 30", process.cwd());
    const out = await jobStopTool.handler({ id }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain(id);
    await waitFor(() => processManager.list().find((p) => p.id === id)?.status === "exited");
    expect(processManager.list().find((p) => p.id === id)?.status).toBe("exited");
  });

  it("未知 id 返回未找到,不抛错", async () => {
    const out = await jobStopTool.handler({ id: "nope-2" }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("未找到后台任务 nope-2");
  });

  it("capability exec、approval auto", () => {
    expect(jobStopTool.capability).toBe("exec");
    expect(jobStopTool.approval).toBe("auto");
  });
});
