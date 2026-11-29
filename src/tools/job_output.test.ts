import { describe, it, expect, afterEach } from "vitest";
import { jobOutputTool } from "./job_output.js";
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
const exited = (id: string) => () => processManager.list().find((p) => p.id === id)?.status === "exited";

describe("JobOutput", () => {
  it("无 id 列出 shell 与子代理两类任务", async () => {
    const tm = createTaskManager();
    tm.registerAsyncAgent({ agentId: "agent-x1", description: "调查分页" });
    const pid = processManager.start("sleep 5", process.cwd());
    const out = await jobOutputTool.handler({}, { workspaceRoot: process.cwd(), taskManager: tm });
    expect(out).toContain("agent-x1");
    expect(out).toContain("调查分页");
    expect(out).toContain(pid);
    expect(out).toContain("sleep 5");
  });

  it("没有任何后台任务时明确说明", async () => {
    const out = await jobOutputTool.handler({}, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("没有后台任务");
  });

  it("agent id 增量返回新消息,二次调用不重复", async () => {
    const tm = createTaskManager();
    tm.registerAsyncAgent({ agentId: "agent-x2", description: "d" });
    tm.appendMessage("agent-x2", { role: "assistant", content: "第一步:读 range.mjs" });
    const ctx = { workspaceRoot: process.cwd(), taskManager: tm };
    const first = await jobOutputTool.handler({ id: "agent-x2" }, ctx);
    expect(first).toContain("第一步");
    tm.appendMessage("agent-x2", { role: "assistant", content: "第二步:定位到 floor" });
    const second = await jobOutputTool.handler({ id: "agent-x2" }, ctx);
    expect(second).toContain("第二步");
    expect(second).not.toContain("第一步");
  });

  it("agent 结束后返回结果", async () => {
    const tm = createTaskManager();
    const bg = tm.registerAsyncAgent({ agentId: "agent-x3", description: "d" });
    tm.update("agent-x3", { status: "completed", result: "根因在 range.mjs:3" }, bg.runId);
    const out = await jobOutputTool.handler({ id: "agent-x3" }, { workspaceRoot: process.cwd(), taskManager: tm });
    expect(out).toContain("completed");
    expect(out).toContain("根因在 range.mjs:3");
  });

  it("proc id 返回新增输出与 exited 状态", async () => {
    const id = processManager.start("echo hello-job", process.cwd());
    await waitFor(exited(id));
    const out = await jobOutputTool.handler({ id }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("hello-job");
    expect(out).toContain("exited");
  });

  it("shell 单次输出超 2 万字符时截断(保留首尾,标注实际字符数)", async () => {
    const id = processManager.start("perl -e 'print \"a\" x 50000'", process.cwd());
    await waitFor(exited(id));
    const out = await jobOutputTool.handler({ id }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("已截断");
    expect(out.length).toBeLessThan(25000);
  });

  it("未知 id 返回未找到,不抛错", async () => {
    const out = await jobOutputTool.handler({ id: "nope-1" }, { workspaceRoot: process.cwd(), taskManager: createTaskManager() });
    expect(out).toContain("未找到后台任务 nope-1");
  });
});
