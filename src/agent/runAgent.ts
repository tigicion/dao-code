import { randomUUID } from "node:crypto";
import { subagentMaxTurns } from "./turn_budget.js";
import { getAgentModel } from "../config/model_selection.js";
export { getAgentModel } from "../config/model_selection.js";
import path from "node:path";
import type { ChatMessage } from "../client/types.js";
import type { ToolContext, Tool } from "../tools/types.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Mode } from "../tools/tools_for_mode.js";
import { PermissionGate } from "../permissions/gate.js";
import { Session } from "../session/session.js";
import type { TurnDeps } from "./loop.js";
import type { AgentDef } from "./agent_defs.js";
import { resolveAgentTools, createProgressTracker } from "./agent_tools.js";
import { recordSidechainMessage, writeAgentMetadata } from "./resume_agent.js";
import { registerAgentHooks, clearAgentHooks, executeSubagentStartHooks, executeSubagentStopHooks, type AgentHookRegistry } from "./agent_hooks.js";



// ---- 类型 ----

/** runAgent 的参数(参考 runAgent 的参数对象) */
export interface RunAgentParams {
  /** agent 定义(含 system prompt / 工具 / 模型 / 权限) */
  agentDef: AgentDef;
  /** 初始消息(用户 task) */
  promptMessages: ChatMessage[];
  /** 父代理的 ToolContext */
  toolUseContext: ToolContext;
  /** 权限检查函数(透传给 runTurn) */
  canUseTool?: unknown;
  /** 覆盖项:后台任务发放的 abortController 与 agentId */
  override?: {
    abortController?: AbortController;
    agentId?: string;
  };
  /** 回合上限覆盖 */
  maxTurns?: number;
  /** 预组装工具池 */
  availableTools?: ToolRegistry;
  /** worktree 隔离路径 */
  worktreePath?: string;
  /** 任务描述(持久化用) */
  description?: string;
  /** sidechain 转录目录(未传时兜底用 process.cwd()/.dao/subagents) */
  subagentsDir?: string;
  /** 父会话的完整项目指令(CLAUDE.md/DAO.md/gitStatus 等已组装好的 system prompt);
   *  agentDef.omitClaudeMd!==true 时拼进子代理 system prompt,省 token 的一次性 agent(explore/plan)不拼。 */
  projectInstructions?: string;
  /** 每条消息回调(活性检测用) */
  onQueryProgress?: () => void;
  // 以下由 index.ts 装配注入(非外部调用者提供)
  /** API 配置 */
  config?: { baseUrl: string; apiKey: string };
  /** 流式聊天函数 */
  streamChat?: TurnDeps["streamChat"];
  /** 工具调用执行器 */
  executeToolCalls?: TurnDeps["executeToolCalls"];
  /** 审批门 */
  gate?: TurnDeps["gate"];
  /** runTurn 函数 */
  runTurn?: (deps: TurnDeps) => Promise<void | import("./background_types.js").TurnOutcome>;
  /** 输出函数 */
  write?: (s: string) => void;
  /** 转录写入回调 */
  writeTranscript?: (messages: ChatMessage[]) => void;
  /** 缓存审计 sink */
  auditSink?: TurnDeps["auditSink"];
  /** 全局 MCP 配置(供 agent 专属 mcpServers 引用名解析) */
  mcpConfig?: import("../mcp/mcp.js").McpConfig;
}

// ---- 子代理上下文 ----
// 消息过滤(filterIncompleteToolCalls)、转录持久化(recordSidechainMessage/writeAgentMetadata)
// 与 resume_agent.ts 共用同一份实现(此前两处各写一份,写读目录拼法还不一致,resume 时会
// 读不到 runAgent 刚写的转录)——canonical 实现在 resume_agent.ts,这里只导入复用。

/** 默认 sidechain 转录目录(未显式传 subagentsDir 时的兜底) */
function defaultSubagentDir(): string {
  return path.join(process.cwd(), ".dao", "subagents");
}

/** 生成 agent ID */
function createAgentId(): string {
  return `agent-${randomUUID().slice(0, 8)}`;
}

/**
 * 给消息数组包一层 push 通知:每次 push 后同步调用 notify()。
 * 用于查询循环感知 runTurn 往 sub.messages 塞了新消息——同进程同事件循环内的数组变化,
 * 没必要靠定时轮询感知,notify 在 push 内同步触发,不引入额外延迟。
 * 只重写这一个数组实例的 push(不影响 Array.prototype),其余数组行为(length/索引/展开)不变。
 */
function withPushNotifier(arr: ChatMessage[], notify: () => void): ChatMessage[] {
  const push = arr.push.bind(arr);
  arr.push = (...items: ChatMessage[]) => {
    const result = push(...items);
    notify();
    return result;
  };
  return arr;
}

// ---- 执行引擎 ----

/**
 * 子代理执行引擎(参考 runAgent)。
 * AsyncGenerator:逐条 yield ChatMessage,上层可消费消息流。
 *
 * 7 个阶段:
 * 1. 参数解析(模型/工具/权限)
 * 2. 上下文构建(system prompt + 消息组装)
 * 3. Agent 级资源初始化(hooks/skills/mcp -- Phase 1 预留接口)
 * 4. 会话创建
 * 5. 查询循环(runTurn + yield)
 * 6. 回调(内置 agent callback)
 * 7. 清理(finally)
 */
export async function* runAgent(params: RunAgentParams): AsyncGenerator<ChatMessage, void> {
  const {
    agentDef,
    promptMessages,
    toolUseContext,
    override,
    maxTurns: maxTurnsOverride,
    availableTools,
    worktreePath,
    description,
    onQueryProgress,
    projectInstructions,
    config,
    streamChat,
    executeToolCalls,
    gate,
    runTurn,
    write = () => {},
    writeTranscript,
    auditSink,
  } = params;

  // ---- 阶段 1:参数解析 ----

  const parentModel = toolUseContext.sessionModel;
  const resolvedModel = getAgentModel(agentDef.model, parentModel);
  const agentId = override?.agentId ?? createAgentId();

  // 工具解析:父工具池 - 全局禁用 - agent 定义的白/黑名单
  const resolvedTools: ToolRegistry = resolveAgentTools(agentDef, availableTools ?? new ToolRegistry()).resolvedTools;

  // 权限:子代理沿用父级权限模式(不能借 agentDef 自行升级到 yolo);permissionMode: plan 只决定
  // Session 只读(写/执行工具从工具表移除),与权限门无关。worktree 子代理以 worktree 为工作区边界。
  const rawPermMode = agentDef.permissionMode;
  const agentMode: Mode = rawPermMode === "plan" ? "plan" : "normal";
  const parentGate = gate as unknown as PermissionGate | undefined;
  let agentGate = gate;
  if (parentGate instanceof PermissionGate) {
    agentGate = parentGate.withOverride(parentGate.getMode(), worktreePath);
  }

  // abort 控制器:后台任务由 taskManager.registerAsyncAgent 发放(JobStop/cancel 经它中止),不链父信号——
  // 主会话按 Esc 只停当前回合,不杀后台子代理。没传(直接调用的兜底路径)时新建并链父信号,finally 里摘监听器。
  const agentAbortController = override?.abortController ?? new AbortController();
  let detachParentAbort: (() => void) | undefined;
  if (!override?.abortController && toolUseContext.signal) {
    const parentSignal = toolUseContext.signal;
    if (parentSignal.aborted) {
      agentAbortController.abort();
    } else {
      const onParentAbort = () => agentAbortController.abort();
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
      detachParentAbort = () => parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  // ---- 阶段 2:上下文构建 ----

  // system prompt:内置 agent 闭包 > 自定义 agent frontmatter content。
  // 除非 agentDef.omitClaudeMd(explore/plan 省 token),否则拼上父级 projectInstructions——
  // 不拼的话子代理完全拿不到 CLAUDE.md/DAO.md/gitStatus 等项目上下文,只剩自己的角色 prompt。
  const own = agentDef.source === "built-in" ? agentDef.getSystemPrompt({ toolUseContext }) : agentDef.getSystemPrompt();
  let agentSystemPrompt = agentDef.omitClaudeMd || !projectInstructions
    ? own
    : `${projectInstructions}\n\n# 你的专用角色(${agentDef.agentType})\n${own}`;

  // 环境信息追加(参考 enhanceSystemPromptWithEnvDetails):子代理需要知道 cwd/platform/工具列表,
  // 否则它不知道自己在哪个目录、用什么命令。
  {
    const cwd = worktreePath ?? toolUseContext.workspaceRoot ?? process.cwd();
    const toolNames = resolvedTools.toApiTools().map((t) => t.function.name).sort().join(", ");
    agentSystemPrompt +=
      `\n\n# 环境信息\n工作目录: ${cwd}\n平台: ${process.platform} ${process.arch}\n可用工具: ${toolNames}` +
      `\n\n# 注意` +
      `\n- bash 调用之间 cwd 会重置,请只用绝对文件路径。` +
      `\n- 最终回复中分享与任务相关的文件路径(用绝对路径,不用相对路径)。只在确切文本是关键信息时才包含代码片段(如你发现的 bug、调用者要求的函数签名)--不要复述你仅仅读过的代码。` +
      `\n- 工具调用前不要使用冒号。像"让我读一下文件:"后跟一个 Read 工具调用,应写成"让我读一下文件。"(句号结尾)。`;
  }

  // criticalSystemReminder:追加到 system prompt 末尾(参考 criticalSystemReminder_EXPERIMENTAL)。
  // system prompt 是 session.messages[0],每轮发给 LLM 且不会被压缩裁剪--等价于 CC 的每轮注入,
  // 但无需每轮临时拼接(缓存安全:内容会话内固定)。
  if (agentDef.criticalSystemReminder) {
    agentSystemPrompt += `\n\n${agentDef.criticalSystemReminder}`;
  }

  // ---- 阶段 3:Agent 级资源初始化 ----
  // Skills:agentDef.skills 预加载指定 skill 正文作为 system 消息(参考 agent 预加载 skills)。
  // MCP:agentDef.mcpServers 连接专属 MCP server,工具注入子代理工具池,finally 清理。
  let agentMcpConnections: import("../mcp/mcp.js").McpConnections | undefined;
  if (agentDef.mcpServers && agentDef.mcpServers.length > 0 && params.mcpConfig) {
    const McpConfig = params.mcpConfig;
    // agent 的 mcpServers 是引用名(如 "github")或内联定义;从全局配置解析。
    const agentServerConfig: Record<string, import("../mcp/mcp.js").McpServerConfig> = {};
    for (const spec of agentDef.mcpServers) {
      if (typeof spec === "string") {
        // 引用名:从全局 MCP 配置查找
        const found = McpConfig.mcpServers?.[spec];
        if (found) agentServerConfig[spec] = found;
      } else {
        // 内联定义:{ name: { command, args, env } }
        for (const [name, cfg] of Object.entries(spec)) agentServerConfig[name] = cfg;
      }
    }
    if (Object.keys(agentServerConfig).length > 0) {
      try {
        const { connectMcpServers } = await import("../mcp/mcp.js");
        agentMcpConnections = await connectMcpServers({ mcpServers: agentServerConfig });
        for (const t of agentMcpConnections.tools) resolvedTools.register(t);
      } catch { /* MCP 连接失败不阻塞子代理启动 */ }
    }
  }

  // Hooks:注册 + 执行 SubagentStart,additionalContext 作为一条 system 消息注入
  const hookRegistry: AgentHookRegistry = new Map();
  if (agentDef.hooks) registerAgentHooks(agentId, agentDef.hooks, hookRegistry);
  const startOutcome = await executeSubagentStartHooks(agentId, agentDef.agentType, hookRegistry, worktreePath ?? toolUseContext.workspaceRoot);

  // 初始消息:system 消息必须在首位(loop.ts 按 session.messages[0] 取 system prompt)。
  const initialMessages: ChatMessage[] = [{ role: "system", content: agentSystemPrompt }, ...promptMessages];
  // initialPrompt:作为首条 user 消息注入(参考 agent initialPrompt)。
  if (agentDef.initialPrompt) {
    initialMessages.push({ role: "user", content: agentDef.initialPrompt });
  }
  // skills 预加载:把指定 skill 正文作为 system 消息注入(参考 agent skills 预加载)。
  if (agentDef.skills && agentDef.skills.length > 0) {
    const allSkills = toolUseContext.skills ?? [];
    for (const skillName of agentDef.skills) {
      const skill = allSkills.find((s) => s.name === skillName || s.slug === skillName);
      if (skill) {
        initialMessages.push({ role: "system", content: `[预加载技能: ${skill.name}]
${skill.body}` });
      }
    }
  }
  if (startOutcome.additionalContext) {
    initialMessages.push({ role: "system", content: `[hook 注入的上下文]\n${startOutcome.additionalContext}` });
  }

  // 转录:写入初始消息 + 元数据(fire-and-forget)
  const subagentsDir = params.subagentsDir ?? defaultSubagentDir();
  for (const m of initialMessages) void recordSidechainMessage(subagentsDir, agentId, m).catch(() => {});
  void writeAgentMetadata(subagentsDir, agentId, {
    agentType: agentDef.agentType,
    ...(description && { description }),
    ...(worktreePath && { worktreePath }),
    model: resolvedModel,
  }).catch(() => {});

  // ---- 阶段 4:会话创建 ----

  const sub = new Session(agentSystemPrompt, resolvedModel);
  sub.mode = agentMode;
  // 替换默认 system message 为组装好的消息序列(已在上面保证包含 system 消息)。
  // 包一层 push 通知:runTurn 往 sub.messages push 新消息时同步唤醒下面的查询循环——
  // 同进程同事件循环内自己写的数组,没道理靠"每 200ms 醒来看一眼长度变没变"的轮询感知
  // 自己的变化,那样中间消息最多要攒够一个轮询周期才 yield 得出去,纯属浪费。
  let wakeQueryLoop: (() => void) | undefined;
  sub.messages = withPushNotifier([...initialMessages], () => wakeQueryLoop?.());

  // 子代理 ToolContext:独立 readFiles/readMeta(不污染父);worktreePath 存在时覆盖工作区根
  const subDepth = (toolUseContext.subagentDepth ?? 0) + 1;
  const durableRunId = toolUseContext.taskManager?.get(agentId)?.runId ?? agentId;
  const saveAgent = () => toolUseContext.durableStore?.saveAgent({taskId:agentId,runId:durableRunId,messages:sub.messages,metadata:{agentType:agentDef.agentType,description,worktreePath,model:resolvedModel}});
  saveAgent();
  const subCtx: ToolContext = {
    ...toolUseContext,
    subagentDepth: subDepth,
    toolScope: durableRunId,
    readFiles: new Set<string>(),
    readMeta: new Map<string, { mtime: number; size: number }>(),
    pendingUnverifiedWrites: new Set<string>(),
    sessionModel: resolvedModel,
    ...(worktreePath ? { workspaceRoot: worktreePath } : {}),
    signal: agentAbortController.signal,
  };

  // ---- 阶段 5:查询循环(边跑边 yield,不等 runTurn 整个跑完) ----

  const tracker = createProgressTracker();
  let yieldedCount = initialMessages.length;

  // yield sub.messages 中尚未 yield 的新消息
  const yieldNewMessages = function* (): Generator<ChatMessage> {
    while (yieldedCount < sub.messages.length) {
      const msg = sub.messages[yieldedCount]!;
      onQueryProgress?.();
      tracker.updateFromMessage(msg);
      void recordSidechainMessage(subagentsDir, agentId, msg).catch(() => {});
      yieldedCount++;
      yield msg;
    }
  };

  try {
    if (runTurn && config && streamChat && executeToolCalls && gate) {
      // 子代理输出攒 buffer(防并发子代理 write 交织)
      const buf: string[] = [];
      let runTurnError: unknown;
      const resolvedGate = agentGate!; // agentGate !== undefined:gate 已在 if 条件中检查,agentGate 要么是 gate 要么是 withModeOverride 的产物

      // runTurn 在后台跑,往 sub.messages push 消息;push 时 withPushNotifier 同步唤醒下面的查询循环
      const runTurnPromise = (async () => {
        const outcome = await runTurn({
          session: sub,
          onCheckpoint: saveAgent,
          config,
          registry: resolvedTools,
          ctx: subCtx,
          gate: resolvedGate,
          streamChat,
          executeToolCalls,
          write: (s) => buf.push(s),
          signal: agentAbortController.signal,
          background: true, // 子代理:遇 529 不重试/不回退
          selfChallenge: true, // 子代理跑确定性卡住检测
          maxTurns: subagentMaxTurns(maxTurnsOverride, agentDef.maxTurns),
          ...(agentDef.effort ? { reasoningEffort: agentDef.effort } : {}),
          ...(auditSink ? { auditSink, auditId: { agent: "sub" as const, subId: agentId, depth: subDepth } } : {}),
        });
        if (outcome?.kind === "failed") throw outcome.error;
        if (outcome?.kind === "interrupted") throw new Error("子代理已中断");
      })();

      // 事件驱动:每轮先把已产出的消息 yield 完,再"睡到下一次 push 或 runTurn 结束"为止——
      // 不设固定周期轮询,wake 由 push 同步触发,runTurnPromise 由 runTurn 结束触发,谁先到算谁。
      while (true) {
        yield* yieldNewMessages();
        const settled = await Promise.race([
          runTurnPromise.then(() => true).catch((e) => { runTurnError = e; return true; }),
          new Promise<boolean>((resolve) => { wakeQueryLoop = () => resolve(false); }),
        ]);
        wakeQueryLoop = undefined;
        if (settled) break;
      }

      // flush runTurn 可能在最后一次 wake 之后又 push 的消息(resolve 和 yield 之间的竞态)
      yield* yieldNewMessages();

      // flush 子代理输出
      if (buf.length) write(buf.join(""));

      if (runTurnError) throw runTurnError;
    } else {
      // 无 runTurn(测试环境):没有消息要 yield
    }

    // 转录落盘
    try { writeTranscript?.(sub.messages); } catch { /* 落盘失败不影响结果 */ }

    // ---- 阶段 6:回调 ----
    // 内置 agent 的 callback(如有)-- Phase 1 无内置 agent 有 callback

  } finally {
    // ---- 阶段 7:清理 ----
    // - 摘掉兜底链的父 abort 监听器(若有):不摘的话,同一个父 signal 被反复派发的
    //   isolate/fork/兜底子代理每次都挂一个 {once:true} 监听器,正常跑完的那些永远不触发、
    //   永远不会自动摘,长会话攒下去就是无界的监听器 + 闭包泄漏。
    detachParentAbort?.();
    // - Hooks 注销 + 执行 SubagentStop(会话已结束,不再收集 additionalContext)
    await executeSubagentStopHooks(agentId, agentDef.agentType, hookRegistry, worktreePath ?? toolUseContext.workspaceRoot).catch(() => {});
    clearAgentHooks(agentId, hookRegistry);
    // - MCP 连接清理:agent 专属 MCP server(阶段3 连接的)
    if (agentMcpConnections) { try { await agentMcpConnections.close(); } catch { /* 已死 */ } }
    // - readFileState 释放(子代理独立 Set/Map,随 GC 回收)
    // - shell tasks / todos 清理(Phase 2,留待后续:子代理派生的后台 shell/TodoWrite 残留目前不清)
  }
}
