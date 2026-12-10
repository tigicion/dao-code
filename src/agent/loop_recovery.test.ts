import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { Session } from "../session/session.js";
import { ToolRegistry } from "../tools/registry.js";
import { defineTool } from "../tools/types.js";
import { executeToolCalls } from "../tools/execute.js";
import { runTurn, type TurnDeps } from "./loop.js";
import type { ToolCall } from "../client/types.js";

const call = (name: string, id = name): ToolCall => ({ id, type: "function", function: { name, arguments: "{}" } });
function fixture(calls: ToolCall[], onCheckpoint: TurnDeps["onCheckpoint"]) {
  const session = new Session("SYS", "m"); session.addUser("start");
  const registry = new ToolRegistry();
  const deps: TurnDeps = {
    session, registry, ctx: { workspaceRoot: "/tmp" },
    config: { baseUrl: "https://unused", apiKey: "unused" },
    gate: { decide: () => "allow", requestBatch: async () => new Map() },
    write: () => {}, executeToolCalls, onCheckpoint,
    streamChat: (() => (async function* () { return { role: "assistant" as const, content: null, tool_calls: calls }; })()) as TurnDeps["streamChat"],
  };
  return { session, registry, deps };
}

describe("回合失败时的工具配对修复", () => {
  it("执行前落盘失败:不执行工具,悬空的 tool_call 补\"结果未知\",返回原始错误", async () => {
    const saveError = new Error("disk full");
    const f = fixture([call("Write")], () => { throw saveError; });
    const write = vi.fn(async () => "written");
    f.registry.register(defineTool({ name: "Write", description: "test", capability: "write", approval: "auto", schema: z.object({}), handler: write }));
    expect(await runTurn(f.deps)).toMatchObject({ kind: "failed", error: saveError });
    expect(write).not.toHaveBeenCalled();
    expect(f.session.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "Write", content: expect.stringContaining("结果未知") });
  });

  it("执行前先落盘一份带 tool_call 的快照,崩溃后续写能看到这批调用", async () => {
    const snapshots: number[] = [];
    const f = fixture([call("Read")], () => { snapshots.push(f.session.messages.length); });
    f.registry.register(defineTool({ name: "Read", description: "test", capability: "read", approval: "auto", schema: z.object({}), handler: async () => "read" }));
    f.deps.streamChat = vi.fn<TurnDeps["streamChat"]>()
      .mockImplementationOnce(() => (async function* () { return { role: "assistant" as const, content: null, tool_calls: [call("Read")] }; })())
      .mockImplementationOnce(() => (async function* () { return { role: "assistant" as const, content: "done" }; })());
    expect(await runTurn(f.deps)).toEqual({ kind: "completed" });
    expect(f.session.messages[snapshots[0]! - 1]).toMatchObject({ role: "assistant", tool_calls: [{ id: "Read" }] });
  });
});
