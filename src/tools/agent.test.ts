import { describe, it, expect, afterEach } from "vitest";
import type { z } from "zod";
import { agentTool } from "./agent.js";
import { createTaskManager } from "../agent/tasks.js";
import type { ChatMessage } from "../client/types.js";
import type { AgentDef } from "../agent/agent_defs.js";
import { jobRows } from "./job_output.js";

// ---- 测试用 fake:ctx.runAgent(AsyncGenerator 引擎)----

function fakeRunAgent(resultText = "OK") {
  const calls: any[] = [];
  const fn = (params: any): AsyncGenerator<ChatMessage, void> => {
    calls.push(params);
    async function* gen(): AsyncGenerator<ChatMessage, void> {
      yield { role: "assistant", content: resultText };
    }
    return gen();
  };
  return { fn, calls };
}

// 可控结束的 runAgent:release(i) 让第 i 个调用产出结果并结束。
function gatedRunAgent() {
  const calls: any[] = [];
  const gates: (() => void)[] = [];
  const fn = (params: any): AsyncGenerator<ChatMessage, void> => {
    calls.push(params);
    const opened = new Promise<void>((resolve) => gates.push(resolve));
    async function* gen(): AsyncGenerator<ChatMessage, void> {
      await opened;
      yield { role: "assistant", content: "done" };
    }
    return gen();
  };
  return { fn, calls, release: (i: number) => gates[i]?.() };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

const GENERAL_PURPOSE = { agentType: "general-purpose", whenToUse: "", source: "built-in", getSystemPrompt: () => "" } as AgentDef;
const EXPLORE = { agentType: "explore", whenToUse: "", source: "built-in", getSystemPrompt: () => "" } as AgentDef;

function mkCtx(over: Record<string, unknown> = {}) {
  const { fn } = fakeRunAgent();
  return {
    workspaceRoot: "/tmp",
    sessionModel: "deepseek-v4-pro",
    readFiles: new Set<string>(),
    subagentDepth: 0,
    agentDefinitions: [GENERAL_PURPOSE, EXPLORE],
    runAgent: fn,
    taskManager: createTaskManager(),
    ...over,
  } as any;
}

afterEach(() => { delete process.env.DAO_MAX_PARALLEL_AGENTS; });

describe("Agent 工具(一律后台)", () => {
  it("一律后台:立即返回 agent id 与结束回合口径,runAgent 拿到后台任务的 abortController,完成后任务结算", async () => {
    const { fn, calls } = fakeRunAgent("调查结论");
    const ctx = mkCtx({ runAgent: fn });
    const out = await agentTool.handler({ description: "查分页", prompt: "定位根因" }, ctx);
    expect(out).toMatch(/已在后台启动子代理 agent-\S+(查分页)/);
    expect(out).toContain("一句话说明状态后结束回合");
    await tick(); await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentDef: { agentType: "general-purpose" } });
    expect(calls[0].override.abortController).toBeInstanceOf(AbortController);
    expect(calls[0].promptMessages).toEqual([{ role: "user", content: "定位根因" }]);
    const task = ctx.taskManager.all()[0];
    expect(task).toMatchObject({ kind: "agent", description: "查分页", status: "completed" });
    expect(task.result).toContain("调查结论");
  });

  it("schema 只接受 description/prompt/agent_type", () => {
    const schema = agentTool.schema as unknown as z.ZodObject<z.ZodRawShape>;
    expect(schema.safeParse({ description: "d", prompt: "p", agent_type: "explore" }).success).toBe(true);
    for (const extra of [{ fork: true }, { tasks: ["a"] }, { background: true }, { isolate: true }, { model: "m" }, { mode: "plan" }]) {
      expect(schema.strict().safeParse({ description: "d", prompt: "p", ...extra }).success).toBe(false);
    }
    expect(schema.safeParse({ prompt: "p" }).success).toBe(false);
  });

  it("agent_type 有效 → 用对应定义", async () => {
    const { fn, calls } = fakeRunAgent();
    await agentTool.handler({ description: "d", prompt: "p", agent_type: "explore" }, mkCtx({ runAgent: fn }));
    await tick();
    expect(calls[0].agentDef.agentType).toBe("explore");
  });

  it("未知 agent_type 返回可用类型列表,不启动", async () => {
    const { fn, calls } = fakeRunAgent();
    const out = await agentTool.handler({ description: "d", prompt: "p", agent_type: "nope" }, mkCtx({ runAgent: fn }));
    expect(out).toContain("general-purpose");
    expect(out).toContain("explore");
    expect(calls).toHaveLength(0);
  });

  it("第 11 个子代理排队:返回 id 且标明排队中,前 10 个任一结束前不调用 runAgent,结束后才开始", async () => {
    const g = gatedRunAgent();
    const ctx = mkCtx({ runAgent: g.fn });
    for (let i = 0; i < 10; i++) await agentTool.handler({ description: `t${i}`, prompt: "p" }, ctx);
    await tick();
    expect(g.calls).toHaveLength(10);
    const out = await agentTool.handler({ description: "t10", prompt: "p" }, ctx);
    expect(out).toContain("排队中");
    await tick();
    expect(g.calls).toHaveLength(10);
    expect(jobRows(ctx.taskManager).filter((r) => r.startsWith("queued"))).toEqual([expect.stringContaining("t10")]);
    g.release(0);
    await tick(); await tick(); await tick();
    expect(g.calls).toHaveLength(11);
    expect(jobRows(ctx.taskManager).some((r) => r.startsWith("queued"))).toBe(false);
  });

  it("排队中的子代理被 cancel 后以 canceled 结算且从不调用 runAgent", async () => {
    process.env.DAO_MAX_PARALLEL_AGENTS = "1";
    const g = gatedRunAgent();
    const ctx = mkCtx({ runAgent: g.fn });
    await agentTool.handler({ description: "first", prompt: "p" }, ctx);
    await agentTool.handler({ description: "queued", prompt: "p" }, ctx);
    await tick();
    const queued = ctx.taskManager.all().find((t: any) => t.description === "queued");
    ctx.taskManager.cancel(queued.id);
    await tick(); await tick();
    expect(ctx.taskManager.get(queued.id)?.status).toBe("canceled");
    g.release(0);
    await tick(); await tick(); await tick();
    expect(g.calls).toHaveLength(1);
  });

  it("子代理内(subagentDepth>=1)调用返回不支持嵌套", async () => {
    const { fn, calls } = fakeRunAgent();
    const out = await agentTool.handler({ description: "d", prompt: "p" }, mkCtx({ runAgent: fn, subagentDepth: 1 }));
    expect(out).toContain("不支持嵌套");
    expect(calls).toHaveLength(0);
  });

  it("没有 runAgent 或 taskManager 时提示不支持", async () => {
    expect(await agentTool.handler({ description: "d", prompt: "p" }, mkCtx({ runAgent: undefined }))).toContain("不支持子代理");
    expect(await agentTool.handler({ description: "d", prompt: "p" }, mkCtx({ taskManager: undefined }))).toContain("不支持子代理");
  });

  it("declares plan capability and auto approval", () => {
    expect(agentTool.capability).toBe("plan");
    expect(agentTool.approval).toBe("auto");
  });
});
