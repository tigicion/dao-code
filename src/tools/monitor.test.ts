import { describe, it, expect, afterEach } from "vitest";
import { monitorTool } from "./monitor.js";
import { jobOutputTool } from "./job_output.js";
import { jobStopTool } from "./job_stop.js";
import { processManager } from "./process_manager.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import type { ExecutionEvent } from "../agent/background_types.js";
import type { ToolContext } from "./types.js";

// 轮询等到条件成立,而不是固定 sleep——底层是真实子进程+定时器,时序不保证,轮询等待才不 flaky。
async function waitUntil(pred: () => boolean, timeoutMs = 8000, stepMs = 30): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil 超时");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

const ctx: ToolContext = { workspaceRoot: process.cwd() };
function observe() {
  const runtime = new BackgroundRuntime([processManager]);
  const raw: ExecutionEvent[] = [];
  const off = processManager.subscribe((e) => raw.push(e));
  const terminal = (id: string) => raw.filter((e) => e.snapshot.taskId === id && ["completed", "failed", "canceled"].includes(e.type));
  const messages = (id: string) => raw.filter((e) => e.snapshot.taskId === id && e.type === "message");
  return { runtime, raw, terminal, messages, off };
}
const idOf = (out: string) => out.match(/id=(\S+)\)/)![1]!;
afterEach(() => { processManager.reset(); });

describe("Monitor", () => {
  it("持续输出后以 3 退出:运行中有合并后的事件、列表只有一项、终态只报一次失败;同时 JobOutput 不吞行", async () => {
    const o = observe();
    const id = idOf(await monitorTool.handler({ command: "for i in $(seq 1 15); do echo line$i; sleep 0.05; done; exit 3", description: "持续输出", persistent: false, timeout_ms: 10000 }, ctx));
    let polled = "";
    while (!o.terminal(id).length) { polled += await jobOutputTool.handler({ id }, ctx); await new Promise((r) => setTimeout(r, 40)); }
    await waitUntil(() => o.runtime.events().some((e) => e.type === "failed"));
    const pushed = o.messages(id).map((e) => e.message).join("\n");
    for (let i = 1; i <= 15; i++) expect(pushed).toContain(`line${i}`);
    expect(o.messages(id).length).toBeGreaterThan(1); // 持续输出时按窗口分批送达,不是等到结束才一次
    expect(o.messages(id).length).toBeLessThan(15); // 合并了,不是一行一条
    expect(o.terminal(id)).toHaveLength(1);
    expect(o.terminal(id)[0]!.type).toBe("failed");
    expect(o.runtime.snapshots().map((s) => s.taskId)).toEqual([id]);
    expect(polled).toContain("line1");
    o.off(); o.runtime.dispose();
  });

  it("普通后台 Bash 输出多行只产生一次完成通知,没有逐行消息", async () => {
    const o = observe();
    const id = processManager.start("printf 'a\\nb\\nc\\n'", process.cwd());
    await waitUntil(() => o.terminal(id).length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(o.terminal(id)).toHaveLength(1); expect(o.messages(id)).toHaveLength(0);
    o.off(); o.runtime.dispose();
  });

  it("超时与 JobStop 同时发生也只结算一次,结果说明超时", async () => {
    const o = observe();
    const id = idOf(await monitorTool.handler({ command: "sleep 30", description: "长跑", persistent: false, timeout_ms: 1000 }, ctx));
    await waitUntil(() => o.raw.some((e) => e.snapshot.taskId === id && e.snapshot.status === "canceling"));
    await jobStopTool.handler({ id }, ctx);
    await waitUntil(() => o.terminal(id).length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(o.terminal(id)).toHaveLength(1);
    expect(o.terminal(id)[0]!.type).toBe("canceled");
    expect(o.terminal(id)[0]!.snapshot.result).toContain("监控超时");
    o.off(); o.runtime.dispose();
  });

  it("persistent 不计时,JobStop 停的就是这个 Shell 作业", async () => {
    const o = observe();
    const id = idOf(await monitorTool.handler({ command: "sleep 30", description: "常驻", persistent: true }, ctx));
    expect(processManager.list().map((p) => p.id)).toEqual([id]);
    await jobStopTool.handler({ id }, ctx);
    await waitUntil(() => o.terminal(id).length > 0);
    expect(o.terminal(id)[0]!.type).toBe("canceled");
    o.off(); o.runtime.dispose();
  });

  it("切到别的会话再切回来,Monitor 继续推送,最后几行也在终态之前送达", async () => {
    const o = observe();
    processManager.setSession("session-a");
    const id = idOf(await monitorTool.handler({ command: "for i in $(seq 1 12); do echo row$i; sleep 0.1; done", description: "切会话", persistent: false, timeout_ms: 10000 }, ctx));
    await waitUntil(() => o.messages(id).length > 0);
    processManager.setSession("session-b");
    await new Promise((r) => setTimeout(r, 300));
    processManager.setSession("session-a");
    await waitUntil(() => o.terminal(id).length > 0);
    const pushed = o.messages(id).map((e) => e.message).join("\n");
    for (let i = 1; i <= 12; i++) expect(pushed).toContain(`row${i}`);
    processManager.setSession(undefined);
    o.off(); o.runtime.dispose();
  });

  it("隐藏 Unicode 的命令走 checkPermissions 强制确认(ask);灾难命令由权限引擎的硬黑名单统一判定", () => {
    expect(monitorTool.checkPermissions!(JSON.stringify({ command: "ls\u200b -la", description: "x" }))).toBe("ask");
    expect(monitorTool.checkPermissions!(JSON.stringify({ command: "rm -rf /", description: "危险" }))).toBeNull();
  });

  it("普通命令 checkPermissions 不干预", () => {
    const result = monitorTool.checkPermissions!(JSON.stringify({ command: "tail -f app.log", description: "看日志" }));
    expect(result).toBeNull();
  });
});
