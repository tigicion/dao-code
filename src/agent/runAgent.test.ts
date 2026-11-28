import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { getAgentModel, filterIncompleteToolCalls, runAgent, type RunAgentParams } from "./runAgent.js";
import { EXPLORE_AGENT, BUNDLED_AGENTS } from "./bundled_agents.js";
import { FORK_AGENT } from "./fork_agent.js";
import type { AgentDef } from "./agent_defs.js";
import { getAgentTranscript } from "./resume_agent.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/types.js";
import type { ApprovalGate } from "../approval/types.js";
import type { TurnDeps } from "./loop.js";
import type { ChatMessage, AssistantMessage, ToolMessage } from "../client/types.js";
import type { BuiltInAgentDef } from "./agent_defs.js";
import { PermissionGate } from "../permissions/gate.js";
import { emptyPermissions } from "../permissions/settings.js";

describe("getAgentModel", () => {
  it("调用级 inherit 优先于 agent 的显式模型，保持主模型完整 ID", () => {
    expect(getAgentModel("deepseek-v4-flash", "GLM-5.3-joybuilder", " INHERIT ")).toBe("GLM-5.3-joybuilder");
    expect(getAgentModel("INHERIT", "gateway-pro", undefined)).toBe("gateway-pro");
  });
  it("agent 定义无 model -> inherit(返回父模型)", () => {
    expect(getAgentModel(undefined, "deepseek-v4-pro", undefined)).toBe("deepseek-v4-pro");
  });

  it("agent 定义 model=inherit -> 返回父模型", () => {
    expect(getAgentModel("inherit", "deepseek-v4-pro", undefined)).toBe("deepseek-v4-pro");
  });

  it("agent 定义 model=flash -> 返回 flash", () => {
    expect(getAgentModel("deepseek-v4-flash", "deepseek-v4-pro", undefined)).toBe("deepseek-v4-flash");
  });

  it("调用级 model 覆盖 > agent 定义 > inherit", () => {
    expect(getAgentModel("deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4-pro-turbo")).toBe("deepseek-v4-pro-turbo");
  });

  it("agent 定义 model > inherit(父模型被覆盖)", () => {
    expect(getAgentModel("deepseek-v4-flash", "deepseek-v4-pro", undefined)).toBe("deepseek-v4-flash");
  });
});

describe("filterIncompleteToolCalls", () => {
  it("保留所有非 assistant 消息", () => {
    const msgs: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    expect(filterIncompleteToolCalls(msgs).length).toBe(2);
  });

  it("过滤未配对 tool_use 的 assistant 消息", () => {
    const assistantWithToolCall: AssistantMessage = {
      role: "assistant",
      content: "let me read",
      tool_calls: [{ id: "tc-1", type: "function", function: { name: "Read", arguments: "{}" } }],
    };
    const msgs: ChatMessage[] = [
      { role: "user", content: "do it" },
      assistantWithToolCall,
      // 没有 tool result 对应 tc-1
      { role: "assistant", content: "done" },
    ];
    const filtered = filterIncompleteToolCalls(msgs);
    // assistantWithToolCall 应被过滤(有 tool_call 但无对应 tool result)
    const assistants = filtered.filter((m) => m.role === "assistant");
    expect(assistants.length).toBe(1);
    expect((assistants[0] as AssistantMessage).content).toBe("done");
  });

  it("保留配对完成的 assistant + tool 消息", () => {
    const assistantWithToolCall: AssistantMessage = {
      role: "assistant",
      content: "let me read",
      tool_calls: [{ id: "tc-1", type: "function", function: { name: "Read", arguments: "{}" } }],
    };
    const toolResult: ToolMessage = {
      role: "tool",
      tool_call_id: "tc-1",
      content: "file content",
    };
    const msgs: ChatMessage[] = [
      { role: "user", content: "do it" },
      assistantWithToolCall,
      toolResult,
      { role: "assistant", content: "done" },
    ];
    const filtered = filterIncompleteToolCalls(msgs);
    expect(filtered.length).toBe(4);
  });

  it("无 tool_calls 的 assistant 消息保留", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    expect(filterIncompleteToolCalls(msgs).length).toBe(2);
  });
});

// ---- 集成测试:阶段 2/3/4/7 接线(memory/hooks/worktree/subagentsDir/system 消息) ----

const stubGate: ApprovalGate = { decide: () => "allow", decideAsync: async () => "allow", requestBatch: async () => new Map() };

function mkTool(name: string): Tool {
  return { name, description: name, schema: z.object({}), handler: async () => "" } as unknown as Tool;
}

function baseParams(overrides: Partial<RunAgentParams>): RunAgentParams {
  return {
    agentDef: { agentType: "t", whenToUse: "", source: "built-in", getSystemPrompt: () => "SYS" } as BuiltInAgentDef,
    promptMessages: [{ role: "user", content: "do it" }],
    toolUseContext: { workspaceRoot: "/tmp", sessionModel: "deepseek-v4-pro" },
    isAsync: false,
    config: { baseUrl: "", apiKey: "" },
    streamChat: (() => {}) as unknown as TurnDeps["streamChat"],
    executeToolCalls: async () => [],
    gate: stubGate,
    runTurn: async (deps) => { deps.session.messages.push({ role: "assistant", content: "done" }); },
    write: () => {},
    ...overrides,
  };
}

async function drain(gen: AsyncGenerator<ChatMessage, void>): Promise<ChatMessage[]> {
  const out: ChatMessage[] = [];
  for await (const m of gen) out.push(m);
  return out;
}

describe("runAgent 阶段接线", () => {
  const definitions: AgentDef[] = [
    ...BUNDLED_AGENTS, FORK_AGENT,
    { agentType: "custom", whenToUse: "", source: "projectSettings", model: "Custom-Pro-joybuilder", getSystemPrompt: () => "SYS" },
    { agentType: "plugin-review", whenToUse: "", source: "plugin", plugin: "test", model: "inherit", getSystemPrompt: () => "SYS" },
  ];
  it.each(definitions.flatMap((agentDef) => [false, true].map((isAsync) => ({ agentDef, isAsync }))))(
    "$agentDef.agentType 的前台/后台模型选择一致 (isAsync=$isAsync)", async ({ agentDef, isAsync }) => {
      vi.stubEnv("DAO_EXPLORE_MODEL", "");
      try {
        for (const override of [undefined, "inherit", "Override-Flash-Channel"]) {
          const parent = "Main-Gateway-CaseSensitive";
          const expected = override === "inherit" ? parent : override ?? (agentDef.agentType === "custom" ? "Custom-Pro-joybuilder" : parent);
          let actual: string | undefined;
          await drain(runAgent(baseParams({ agentDef, isAsync, model: override,
            toolUseContext: { workspaceRoot: "/tmp", sessionModel: parent },
            runTurn: async (deps) => { actual = deps.session.model; expect(deps.ctx.sessionModel).toBe(expected); },
          })));
          expect(actual).toBe(expected);
        }
      } finally { vi.unstubAllEnvs(); }
    });
  it("缺少主模型时在请求模型前报配置错误", async () => {
    const query = vi.fn(async () => {});
    await expect(drain(runAgent(baseParams({ toolUseContext: { workspaceRoot: "/tmp" }, runTurn: query })))).rejects.toThrow("缺少可继承的主模型");
    expect(query).not.toHaveBeenCalled();
  });
  it("explore 在网关中跟随当前主模型，切换模型后新任务使用新模型且保留只读工具限制", async () => {
    const previous = process.env.DAO_EXPLORE_MODEL;
    delete process.env.DAO_EXPLORE_MODEL;
    try {
      const pool = new ToolRegistry();
      for (const name of ["Read", "Grep", "Write", "Edit", "Agent"]) pool.register(mkTool(name));
      for (const model of ["GLM-5.3-joybuilder", "Claude-Opus-4.8-joybuilder"]) {
        await drain(runAgent(baseParams({
          agentDef: EXPLORE_AGENT,
          toolUseContext: { workspaceRoot: "/tmp", sessionModel: model },
          availableTools: pool,
          runTurn: async (deps) => {
            expect(deps.session.model).toBe(model);
            expect(deps.ctx.sessionModel).toBe(model);
            expect(deps.registry.get("Read")).toBeDefined();
            for (const name of ["Write", "Edit", "Agent"]) expect(deps.registry.get(name)).toBeUndefined();
            deps.session.messages.push({ role: "assistant", content: "审查完成" });
          },
        })));
      }
    } finally {
      if (previous === undefined) delete process.env.DAO_EXPLORE_MODEL;
      else process.env.DAO_EXPLORE_MODEL = previous;
    }
  });
  it("passes the resolved subagent budget to the query loop", async () => {
    const previous = process.env.DAO_SUBAGENT_MAX_TURNS;
    process.env.DAO_SUBAGENT_MAX_TURNS = "800";
    try {
      let limit: number | undefined;
      await drain(runAgent(baseParams({ runTurn: async (deps) => { limit = deps.maxTurns; } })));
      expect(limit).toBe(800);
    } finally {
      if (previous === undefined) delete process.env.DAO_SUBAGENT_MAX_TURNS;
      else process.env.DAO_SUBAGENT_MAX_TURNS = previous;
    }
  });
  it("非 fork 路径:system 消息不再从 session.messages 里丢失(旧 bug:整体替换丢了 Session 构造函数塞的 system)", async () => {
    let capturedMessages: ChatMessage[] | undefined;
    const params = baseParams({
      agentDef: { agentType: "t", whenToUse: "", source: "built-in", getSystemPrompt: () => "我是子代理系统提示" } as BuiltInAgentDef,
      runTurn: async (deps) => {
        capturedMessages = [...deps.session.messages];
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(capturedMessages![0]).toEqual({ role: "system", content: expect.stringContaining("我是子代理系统提示") });
  });

  it("内置 agent 默认(omitClaudeMd 未设)拼上父级 projectInstructions(否则子代理完全拿不到 CLAUDE.md/项目上下文)", async () => {
    let capturedMessages: ChatMessage[] | undefined;
    const params = baseParams({
      agentDef: { agentType: "general-purpose", whenToUse: "", source: "built-in", getSystemPrompt: () => "我是通用子代理" } as BuiltInAgentDef,
      projectInstructions: "# 项目须知\n用 TypeScript,遵守 CLAUDE.md",
      runTurn: async (deps) => {
        capturedMessages = [...deps.session.messages];
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    const sysText = typeof capturedMessages![0]!.content === "string" ? capturedMessages![0]!.content as string : "";
    expect(sysText).toContain("项目须知");
    expect(sysText).toContain("我是通用子代理");
  });

  it("agentDef.omitClaudeMd=true 时不拼 projectInstructions(explore/plan 省 token,只留自己的角色 prompt)", async () => {
    let capturedMessages: ChatMessage[] | undefined;
    const params = baseParams({
      agentDef: { agentType: "explore", whenToUse: "", source: "built-in", omitClaudeMd: true, getSystemPrompt: () => "我是探查子代理" } as BuiltInAgentDef,
      projectInstructions: "# 项目须知\n用 TypeScript,遵守 CLAUDE.md",
      runTurn: async (deps) => {
        capturedMessages = [...deps.session.messages];
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    const sysText = typeof capturedMessages![0]!.content === "string" ? capturedMessages![0]!.content as string : "";
    expect(sysText).not.toContain("项目须知");
    expect(sysText).toContain("我是探查子代理");
  });

  it("agentDef.hooks.SubagentStart 的 additionalContext 作为消息注入", async () => {
    let capturedMessages: ChatMessage[] | undefined;
    const params = baseParams({
      agentDef: {
        agentType: "hook-agent", whenToUse: "", source: "built-in",
        hooks: { SubagentStart: [{ command: "echo '来自hook的上下文'" }] },
        getSystemPrompt: () => "SYS",
      } as BuiltInAgentDef,
      runTurn: async (deps) => {
        capturedMessages = [...deps.session.messages];
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    const joined = capturedMessages!.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(joined).toContain("来自hook的上下文");
  });

  it("agentDef.hooks.SubagentStop 在 finally 里真的执行(用真实命令验证接线,而非只留注释)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dao-hook-stop-"));
    const marker = path.join(dir, "stopped.txt");
    const params = baseParams({
      agentDef: {
        agentType: "hook-agent", whenToUse: "", source: "built-in",
        hooks: { SubagentStop: [{ command: `touch ${marker}` }] },
        getSystemPrompt: () => "SYS",
      } as BuiltInAgentDef,
    });
    await drain(runAgent(params));
    await new Promise((r) => setTimeout(r, 50)); // hook 命令异步执行,给它一点时间落盘
    expect(existsSync(marker)).toBe(true);
  });

  it("调用级 mode 覆盖 agentDef.permissionMode(优先级:调用级 > agentDef > normal)", async () => {
    let capturedMode: string | undefined;
    const params = baseParams({
      agentDef: { agentType: "t", whenToUse: "", source: "built-in", permissionMode: "normal", getSystemPrompt: () => "SYS" } as BuiltInAgentDef,
      mode: "plan",
      runTurn: async (deps) => {
        capturedMode = deps.session.mode;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(capturedMode).toBe("plan");
  });

  it("未传调用级 mode 时,回退到 agentDef.permissionMode", async () => {
    let capturedMode: string | undefined;
    const params = baseParams({
      agentDef: { agentType: "t", whenToUse: "", source: "built-in", permissionMode: "plan", getSystemPrompt: () => "SYS" } as BuiltInAgentDef,
      runTurn: async (deps) => {
        capturedMode = deps.session.mode;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(capturedMode).toBe("plan");
  });

  it("messageParent 透传进子代理的 subCtx(后台子代理给父发 mid-run 消息用)", async () => {
    let capturedMessageParent: ((m: string) => void) | undefined;
    const mp = () => {};
    const params = baseParams({
      messageParent: mp,
      runTurn: async (deps) => {
        capturedMessageParent = deps.ctx.messageParent;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(capturedMessageParent).toBe(mp);
  });

  it("worktreePath 覆盖子代理的 workspaceRoot", async () => {
    let capturedWorkspaceRoot: string | undefined;
    const params = baseParams({
      worktreePath: "/tmp/some-worktree",
      runTurn: async (deps) => {
        capturedWorkspaceRoot = deps.ctx.workspaceRoot;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(capturedWorkspaceRoot).toBe("/tmp/some-worktree");
  });

  it("subagentsDir 透传:转录写到指定目录,而不是 process.cwd() 硬编码", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dao-subagentsdir-"));
    const params = baseParams({
      subagentsDir: dir,
      override: { agentId: "fixed-agent-id" },
    });
    await drain(runAgent(params));
    await new Promise((r) => setTimeout(r, 20));
    const transcript = await getAgentTranscript(dir, "fixed-agent-id");
    expect(transcript).not.toBeNull();
    expect(transcript!.messages.some((m) => m.role === "assistant")).toBe(true);
  });

  it("onCacheSafeParams 传的是 sub.messages 引用(随 runTurn 增长),不是 initialMessages 静态快照", async () => {
    let capturedRef: ChatMessage[] | undefined;
    const params = baseParams({
      onCacheSafeParams: (p) => { capturedRef = p.forkContextMessages; },
      runTurn: async (deps) => {
        // 回调已经在阶段 4 触发了,此刻 capturedRef 应指向 sub.messages
        // runTurn 还没 push 新消息,长度应等于初始消息数
        expect(capturedRef).toBeDefined();
        const lenBefore = capturedRef!.length;
        deps.session.messages.push({ role: "assistant", content: "done" });
        // push 后 capturedRef 应同步增长(同一引用)
        expect(capturedRef!.length).toBe(lenBefore + 1);
      },
    });
    await drain(runAgent(params));
    // 跑完后 capturedRef 应包含 runTurn push 的消息
    expect(capturedRef!.some((m) => m.role === "assistant")).toBe(true);
  });

  it("消息在 runTurn 期间逐条 yield(而非跑完后一次性),验证流式", async () => {
    // runTurn 分两阶段 push 消息,中间等一下--如果 runAgent 是流式的,
    // 第一条消息应该在 runTurn 还没返回时就能 yield 出来。
    let firstMessageYielded = false;
    let runTurnReturned = false;
    const params = baseParams({
      runTurn: async (deps) => {
        deps.session.messages.push({ role: "assistant", content: "第一条" });
        // 等一小段时间,让轮询有机会 yield
        await new Promise((r) => setTimeout(r, 50));
        deps.session.messages.push({ role: "assistant", content: "第二条" });
        runTurnReturned = true;
      },
    });
    const out: ChatMessage[] = [];
    for await (const m of runAgent(params)) {
      out.push(m);
      if (out.length === 1) firstMessageYielded = !runTurnReturned; // 第一条 yield 时 runTurn 还没返回
    }
    expect(out.length).toBe(2);
    expect(out[0]!.content).toBe("第一条");
    expect(out[1]!.content).toBe("第二条");
    expect(firstMessageYielded).toBe(true); // 第一条在 runTurn 返回前就 yield 了
  });

  it("runTurn 抛错 -> 已 yield 的消息不丢,错误重新抛出", async () => {
    const params = baseParams({
      runTurn: async (deps) => {
        deps.session.messages.push({ role: "assistant", content: "成功消息" });
        await new Promise((r) => setTimeout(r, 50));
        throw new Error("runTurn 炸了");
      },
    });
    const out: ChatMessage[] = [];
    let caught: Error | undefined;
    try {
      for await (const m of runAgent(params)) out.push(m);
    } catch (e) {
      caught = e as Error;
    }
    expect(out.length).toBe(1); // 成功消息不丢
    expect(out[0]!.content).toBe("成功消息");
    expect(caught!.message).toBe("runTurn 炸了");
  });

  it("同步子代理也拿到真实 abortController(此前 isAsync:false 时 signal 恒 undefined,TaskStop/cancel 无 controller 可 abort)", async () => {
    let capturedSignal: AbortSignal | undefined;
    const params = baseParams({
      isAsync: false,
      runTurn: async (deps) => {
        capturedSignal = deps.signal;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    for await (const _m of runAgent(params)) { /* drain */ }
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal!.aborted).toBe(false);
  });

  it("同步子代理链上父的 signal:父在子还没跑完时 abort,子的 signal 也 abort(保留'父 ESC 连带杀子'的原行为)", async () => {
    // 注意:必须在 runTurn 执行期间(finally 清理之前)观察 abort 传导——子代理跑完后
    // finally 会主动解绑这条监听器(修复了监听器永久挂在父 signal 上的泄漏),所以"跑完之后
    // 父再 abort"不该再影响已经结束的子代理,这里验证的是"还在跑的时候"父 abort 会连带杀子。
    const parentAbort = new AbortController();
    let observedAbortDuringRun = false;
    const params = baseParams({
      isAsync: false,
      toolUseContext: { workspaceRoot: "/tmp", sessionModel: "deepseek-v4-pro", signal: parentAbort.signal },
      runTurn: async (deps) => {
        expect(deps.signal!.aborted).toBe(false);
        parentAbort.abort();
        observedAbortDuringRun = deps.signal!.aborted;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    for await (const _m of runAgent(params)) { /* drain */ }
    expect(observedAbortDuringRun).toBe(true);
  });

  it("跑完之后清理监听器:子代理正常结束后,父再 abort 不再影响它(修复监听器永久挂在父 signal 上的泄漏)", async () => {
    const parentAbort = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const params = baseParams({
      isAsync: false,
      toolUseContext: { workspaceRoot: "/tmp", sessionModel: "deepseek-v4-pro", signal: parentAbort.signal },
      runTurn: async (deps) => {
        capturedSignal = deps.signal;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    for await (const _m of runAgent(params)) { /* drain */ }
    parentAbort.abort(); // 子代理早就跑完了,这次 abort 不该再传导
    expect(capturedSignal!.aborted).toBe(false);
  });

  it("调用方传入 override.abortController 时(前台路径由 agent.ts 自己管父信号链,不走 runAgent 内部兜底链),不重复挂监听器,但独立 abort 依然生效", async () => {
    const parentAbort = new AbortController();
    const ownController = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const params = baseParams({
      isAsync: false,
      toolUseContext: { workspaceRoot: "/tmp", sessionModel: "deepseek-v4-pro", signal: parentAbort.signal },
      override: { abortController: ownController },
      runTurn: async (deps) => {
        capturedSignal = deps.signal;
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    for await (const _m of runAgent(params)) { /* drain */ }
    expect(capturedSignal).toBe(ownController.signal);
    // 独立 abort(模拟 taskManager.cancel())依然生效,不需要父也一起死
    ownController.abort();
    expect(capturedSignal!.aborted).toBe(true);
  });
});

describe("runAgent 子代理权限门(auto 模式分类器上下文)", () => {
  // 复盘 session 20260721-215548-uq75:auto 模式主 agent 派子代理,子代理跑 npm run typecheck
  // 这类完全无害、跟自己任务高度相关的命令,却被反复转人工确认。根因是子代理的 gate 虽然靠
  // withModeOverride 换了 mode,但分类器绑死的还是根 session 的转录——子代理自己在做什么,
  // 分类器完全看不见,"相关性"判断必然失真。这里验证 runAgent 把子代理自己的 sub.messages
  // 接给了子代理 gate 的分类器,而不是父级传进来的那份。
  it("子代理是真实 PermissionGate 时,分类器收到的是子代理自己的 messages,不是父级传入的", async () => {
    const received: ChatMessage[][] = [];
    const parentMessages: ChatMessage[] = [{ role: "user", content: "根会话消息,不该被子代理分类器看到" }];
    const parentGate = new PermissionGate(
      () => "default", // 父级 mode 无所谓,agentDef.permissionMode="auto" 会覆盖
      () => emptyPermissions(),
      async (reqs) => new Map(reqs.map((r) => [r.id, "deny" as const])),
      async () => {},
      () => {},
      async (_t, _a, messages) => { received.push(messages); return true; },
      () => parentMessages,
    );
    const params = baseParams({
      gate: parentGate,
      agentDef: { agentType: "t", whenToUse: "", source: "built-in", permissionMode: "auto", getSystemPrompt: () => "子代理系统提示" } as BuiltInAgentDef,
      runTurn: async (deps) => {
        await deps.gate.requestBatch([
          { id: "1", toolName: "Bash", capability: "exec", summary: "", argsJson: '{"command":"npm run typecheck"}' },
        ]);
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(received).toHaveLength(1);
    expect(received[0]).not.toBe(parentMessages);
    expect(received[0]!.some((m) => m.role === "system" && String(m.content).includes("子代理系统提示"))).toBe(true);
  });

  // 真实撞见(2026-08-01,torch-tensor-parallelism + video-processing 两次独立 terminal-bench trial):
  // headless(--yolo --eval,无人可应答审批)会话派 verify/general-purpose 子代理时,子代理的综合
  // Bash 调用被"用户拒绝执行该工具"拒掉——根因是 VERIFY_AGENT/GENERAL_PURPOSE_AGENT 都声明了
  // permissionMode:"auto",而 auto 下敏感目标/危险命令仍会落到 ask,ask 在无人应答的 headless
  // 场景下恒等于拒绝。父级会话本身是 bypassPermissions(yolo)时,子代理不该被自己声明的权限模式
  // 降级到一个"必须有人应答"的模式——没有人能应答。
  it("父级 gate 处于 bypassPermissions(yolo)时,子代理即便声明 permissionMode=auto,exec 类调用也不会被降级到需要人工应答的 ask", async () => {
    let promptCalled = false;
    const parentGate = new PermissionGate(
      () => "bypassPermissions",
      () => emptyPermissions(),
      async (reqs) => { promptCalled = true; return new Map(reqs.map((r) => [r.id, "deny" as const])); },
      async () => {},
      () => {},
      undefined,
      () => [],
    );
    let decision: string | undefined;
    const params = baseParams({
      gate: parentGate,
      agentDef: { agentType: "verify", whenToUse: "", source: "built-in", permissionMode: "auto", getSystemPrompt: () => "" } as BuiltInAgentDef,
      runTurn: async (deps) => {
        decision = deps.gate.decide("Bash", '{"command":"python3 script.py"}', { capability: "exec" } as Tool);
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(decision).toBe("allow");
    expect(promptCalled).toBe(false);
  });

  it("父级 gate 处于普通交互模式(如 default)时,子代理声明的 permissionMode=auto 照常生效(不受上面 yolo 特判影响)", async () => {
    const parentGate = new PermissionGate(
      () => "default",
      () => emptyPermissions(),
      async (reqs) => new Map(reqs.map((r) => [r.id, "deny" as const])),
      async () => {},
      () => {},
      undefined,
      () => [],
    );
    let decision: string | undefined;
    const params = baseParams({
      gate: parentGate,
      agentDef: { agentType: "verify", whenToUse: "", source: "built-in", permissionMode: "auto", getSystemPrompt: () => "" } as BuiltInAgentDef,
      runTurn: async (deps) => {
        decision = deps.gate.decide("Bash", '{"command":"python3 script.py"}', { capability: "exec" } as Tool);
        deps.session.messages.push({ role: "assistant", content: "done" });
      },
    });
    await drain(runAgent(params));
    expect(decision).toBe("ask");
  });
});
