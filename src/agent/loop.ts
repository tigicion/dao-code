import type { BackgroundRuntime } from "./background_runtime.js";
import { repairToolPairs } from "../session/recovery.js";
import type { TurnOutcome } from "./background_types.js";
import type {
  AssistantMessage,
  ChatMessage,
  StreamChatOptions,
  StreamDelta,
  ToolCall,
  ToolMessage,
} from "../client/types.js";
import type { ToolContext } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ApprovalGate } from "../approval/types.js";
import type { CacheAuditSink, CacheAuditInput } from "../session/cache_audit.js";
import type { Session } from "../session/session.js";
import { getLang } from "../i18n/i18n.js";
import { apiToolsForMode } from "../tools/tools_for_mode.js";
import { consumeStream, plainEvents, type TurnEvents } from "../tui/render.js";
import { isContextLengthError, isRateLimitError, isTransientError } from "../client/client.js";

type ApiTools = ReturnType<typeof apiToolsForMode>;

// 主模型持续不可用(过载/超时/网络,原地重试一次仍失败)的哨兵:runTurnInner 捕获后以 failed 收尾,
// 与"真正的请求错误"区分开(后者原样上抛)。
class ModelUnavailable extends Error {
  constructor(original: string) {
    super(`模型请求持续失败(疑似过载/超时/网络问题),重试一次仍未恢复:${original}`);
    this.name = "ModelUnavailable";
  }
}

const envNum = (name: string, fallback: number): number => Number(process.env[name]) || fallback;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const hasText = (m: AssistantMessage) => typeof m.content === "string" && m.content.trim().length > 0;
const isEmpty = (m: AssistantMessage) => !m.tool_calls?.length && !hasText(m);

// 廉价稳定哈希(djb2):只用于"是否变化"的缓存归因指纹,不求抗碰撞。
function cheapHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// 半截/非法 JSON 的 tool_call arguments 落库前换成 "{}":执行仍用原始内容(报错信息不变),
// 但历史里的坏消息会在之后每轮重发,校验严格的 provider(如 ARK)会判 400。
function sanitizeForHistory(assistant: AssistantMessage): AssistantMessage {
  if (!assistant.tool_calls?.length) return assistant;
  const isValidJson = (s: string): boolean => { try { JSON.parse(s || "{}"); return true; } catch { return false; } };
  if (assistant.tool_calls.every((tc) => isValidJson(tc.function.arguments))) return assistant;
  return {
    ...assistant,
    tool_calls: assistant.tool_calls.map((tc) =>
      isValidJson(tc.function.arguments) ? tc : { ...tc, function: { ...tc.function, arguments: "{}" } },
    ),
  };
}

// 续写/恢复时对从磁盘加载的旧历史做同样的清洗(旧版本进程可能已把坏消息写进 state.json)。
export function sanitizeHistoryForResume(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => (m.role === "assistant" ? sanitizeForHistory(m) : m));
}

export interface TurnDeps {
  session: Session;
  config: { baseUrl: string; apiKey: string };
  registry: ToolRegistry;
  ctx: ToolContext;
  gate: ApprovalGate;
  streamChat: (opts: StreamChatOptions) => AsyncGenerator<StreamDelta, AssistantMessage>;
  executeToolCalls: (
    toolCalls: ToolCall[],
    registry: ToolRegistry,
    ctx: ToolContext,
    gate: ApprovalGate,
  ) => Promise<ToolMessage[]>;
  write: (s: string) => void;
  // 渲染事件汇:省略则用 plainEvents(write)(eval/子代理/非 TTY);Ink 路径传自己的适配器。
  events?: TurnEvents;
  maxTurns?: number;
  // reasoning effort 覆盖(子代理 agentDef.effort);省略则用 DAO_REASONING_EFFORT,默认 max。
  reasoningEffort?: string;
  // 取消信号(ESC/超时):透传给 streamChat 与工具 ctx。
  signal?: AbortSignal;
  // 以下两个注入源只在工具轮边界消费:异步事件若直接 push,可能插进未闭合的
  // assistant(tool_calls)/tool 之间,下一次请求会 400。
  drainMcpNotices?: () => string[]; // MCP server 状态变化(system)
  drainEnvNotices?: () => string[]; // 环境探测慢字段补投递(system,只主会话)
  // 上下文超限时压缩后重试本轮(反应式);shouldCompact 为 true 时在工具轮前主动压缩。
  compact?: () => Promise<void>;
  shouldCompact?: () => boolean;
  // 限流菜单:其它账号列表 + 切换并等凭据就绪(false=切换失败)。
  listOtherAccounts?: () => { name: string }[];
  switchAccountAndWait?: (name: string) => Promise<boolean>;
  // 本轮写/改过文件时调用,返回非空则作为 [诊断] 系统消息回灌。
  diagnose?: () => Promise<string | undefined>;
  // 后台运行(子代理/后台任务):不做任何 loop 级重试,防并行子代理级联放大。
  background?: boolean;
  // 缓存审计:每次 API 调用落进根会话 cache.jsonl。
  auditSink?: CacheAuditSink;
  auditId?: { agent: CacheAuditInput["agent"]; subId?: string; depth: number };
  // 每个工具轮落盘,回合中途异常不连带丢掉已成功的工具调用。
  onCheckpoint?: () => void | Promise<void>;
  backgroundRuntime?: BackgroundRuntime;
  // 安全边界:投递排队输入/后台结果,返回是否加入了新消息;"peek" 用于最后一个可用轮,只检查不投递。
  onBoundary?: (mode?: "peek") => Promise<boolean | void>;
}

// 一个回合内共享的只读上下文。
interface TurnCtx {
  deps: TurnDeps;
  session: Session;
  events: TurnEvents;
  signal?: AbortSignal;
  effort: string;
}

interface RequestOpts {
  effort?: string;
  maxTokens?: number;
  forceToolCall?: boolean;
}

interface Reply {
  message: AssistantMessage;
  // finish_reason=length 且无 content/tool_calls:推理把输出预算烧光了。
  truncated: boolean;
}

// ───────────────────────── 单次请求(带韧性) ─────────────────────────

// 一次"请求模型":流式 + 上下文超限压缩重试 + 限流退避/换账号 + 过载原地重试一次。
async function request(tc: TurnCtx, tools: ApiTools, turn: number, opts: RequestOpts = {}): Promise<Reply> {
  const { deps, session, events, signal } = tc;
  let ctxRetries = 0;
  let transientRetried = false;
  let rateLimitRetries = 0;
  for (;;) {
    // 【缓存纪律】请求体就是 session.messages 本身,绝不在尾部临时拼每轮变化的内容;
    // 提醒类内容一律 append 进历史(append-only,前缀缓存安全)。
    const sent = session.messages;
    const model = session.model;
    const sysRaw = typeof sent[0]?.content === "string" ? sent[0].content : "";
    const toolsRaw = JSON.stringify(tools);
    session.notePrefix({ model, sys: cheapHash(sysRaw), tools: cheapHash(toolsRaw) });
    let truncated = false;
    try {
      deps.backgroundRuntime?.modelRequested();
      const gen = deps.streamChat({
        baseUrl: deps.config.baseUrl,
        apiKey: deps.config.apiKey,
        model,
        messages: sent,
        ...(tools.length > 0 ? { tools, parallelToolCalls: true } : {}),
        extra: {
          reasoning_effort: opts.effort ?? tc.effort,
          // tool_choice=required 是否被遵守因 provider 而异(火山方舟一律 400),调用方负责兜底。
          ...(opts.forceToolCall ? { tool_choice: "required" } : {}),
        },
        ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
        onUsage: (u) => {
          session.addUsage(u, model);
          deps.auditSink?.record({
            agent: deps.auditId?.agent ?? "main",
            ...(deps.auditId?.subId ? { subId: deps.auditId.subId } : {}),
            depth: deps.auditId?.depth ?? 0,
            turn, model, usage: u, sys: sysRaw, tools: toolsRaw, tail: "",
            // 惰性:只有审计真正开启时才序列化整段历史。
            ...(deps.auditId?.agent === "main" ? { msgs: () => JSON.stringify(sent) } : {}),
          });
        },
        // 服务端内容过滤返回的是通用拒答文案,混在正常回合里看不出来;确定性拦截,重试无意义,只提示。
        onFinishReason: (r) => {
          if (r === "content_filter") events.notice("\n[⚠ 本轮回复被服务端内容过滤拦截(finish_reason=content_filter),不是模型真实的回答]\n");
        },
        onEmptyTruncation: () => { truncated = true; },
        signal,
        background: deps.background,
      });
      return { message: await consumeStream(gen, events), truncated };
    } catch (e) {
      if (signal?.aborted) throw e;
      if (isContextLengthError(e) && deps.compact && ctxRetries < 2) {
        ctxRetries++;
        events.notice("\n[上下文超限,自动压缩后重试…]\n");
        await deps.compact();
        continue;
      }
      // 后台运行不做 loop 级重试,原样上抛给自己的调用方。
      if (deps.background) throw e;
      const msg = e instanceof Error ? e.message : String(e);

      if (isRateLimitError(e)) {
        const abortErr = () => new Error(`已中止:当前账号触发限流(请求频率/配额超限)。可运行 /account 切换到其它账号后重新发送消息。\n原始错误:${msg}`);
        if (deps.ctx.askChoice) {
          // 交互:问用户——等待重试 / 切账号(持久生效)/ 中止。
          events.notice(`\n[⚠ 请求失败] ${msg}\n`);
          const accounts = (deps.listOtherAccounts?.() ?? []).map((a) => ({ label: `切到账号「${a.name}」重试`, name: a.name }));
          const choice = await deps.ctx.askChoice("当前账号触发限流(请求频率/配额超限)。接下来怎么办?", [
            "等待后用当前模型重试",
            ...accounts.map((a) => a.label),
            "中止本轮(稍后可用 /account 切换账号)",
          ]);
          const account = accounts.find((a) => a.label === choice);
          if (account && deps.switchAccountAndWait) {
            if (await deps.switchAccountAndWait(account.name)) {
              events.notice(`\n[已切换到账号「${account.name}」,继续重试…]\n`);
              continue;
            }
            events.notice(`\n[切换到账号「${account.name}」失败(账号不存在或凭据解析失败),仍在原账号]\n`);
          }
          if (!choice.startsWith("等待")) throw abortErr();
        } else if (rateLimitRetries >= envNum("DAO_RATE_LIMIT_MAX_RETRIES", 5)) {
          throw abortErr();
        }
        rateLimitRetries++;
        const waitMs = Math.min(envNum("DAO_RATE_LIMIT_WAIT_MS", 5000) * rateLimitRetries, 30000);
        events.notice(deps.ctx.askChoice
          ? `\n[等待 ${Math.round(waitMs / 1000)}s 后重试(仍用当前模型)…]\n`
          : `\n[限流,等待 ${Math.round(waitMs / 1000)}s 后重试(第 ${rateLimitRetries}/${envNum("DAO_RATE_LIMIT_MAX_RETRIES", 5)} 次)…]\n`);
        await sleep(waitMs);
        continue;
      }

      // 过载/5xx/超时/网络(client 内部重试与非流式兜底已耗尽):原地重试一次,仍失败则体面停下。
      if (isTransientError(e)) {
        if (transientRetried) throw new ModelUnavailable(msg);
        transientRetried = true;
        events.notice(`\n[请求失败(疑似过载/超时/网络问题),重试一次…]\n`);
        await sleep(envNum("DAO_HARD_RETRY_DELAY_MS", 1000));
        continue;
      }
      throw e;
    }
  }
}

// ───────────────────────── 空响应恢复 ─────────────────────────

// 推理耗尽预算后那次强制重试允许的工具:缺的是动作不是信息,Bash 已覆盖查看能力。
// 网关不校验 tool_calls 是否在 tools 内时(火山方舟)这只是软偏置。
const FORCED_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "Bash"]);

const CONVERGE_HINT =
  "[提示] 上一轮的思考过程用尽了输出预算,还没有给出最终回答或工具调用就被截断。" +
  "这一轮的回复第一步必须是一次工具调用,不允许先输出任何推导性自由文本——" +
  "如果是在反复心算/手工推导同一类计算(坐标偏移、字节位置、进制换算等)," +
  "直接调用 Bash 或 Write 写一个一次性程序把它跑出来,不要在文字里重新推一遍。" +
  "惯用的脚本语言(如 python)如果在这个环境里不可用,换一种环境里确实存在的" +
  "语言/编译器(node、perl、awk,或任务本身已保证存在的编译器如 gcc/cc)写," +
  "目标是自动化而不是固定某一种语言。" +
  "更根本的是收敛方式:不要试图在文字里把完整方案想清楚、验证过一切分支后再动手——" +
  "先写一个局部正确、哪怕明知不完整/大概率有 bug 的版本落地,跑起来看真实结果," +
  "再根据具体反馈小步修正,比继续在脑内推演更完整的方案更接近目标;每一步只解决" +
  "当前卡住的这一个具体问题,不要在动手前就想着一次性覆盖所有情况。";

// 记住哪些会话的端点不接受 tool_choice=required,之后直接走普通重试,不再白发一次请求。
const forcingUnsupported = new WeakSet<Session>();

// 空响应(无 content 无 tool_calls)不能入库(DeepSeek 会 400),也不能当成"模型说完了":
// 实测多是推理未收敛。普通空响应原样重发;推理耗尽预算则注入收敛提示,降 effort、
// 加大 max_tokens、并尽量强制工具调用(网关不支持则回退普通请求)。
// 返回非空回复;"aborted" 表示用户取消;undefined 表示重试耗尽。
async function recoverEmpty(tc: TurnCtx, tools: ApiTools, turn: number, first: Reply): Promise<AssistantMessage | "aborted" | undefined> {
  const { session, events, signal } = tc;
  const maxRetries = envNum("DAO_EMPTY_MAX_RETRIES", 2);
  let reply = first;
  for (let i = 0; i < maxRetries; i++) {
    if (signal?.aborted) return "aborted";
    if (!reply.truncated) {
      events.notice(`\n[模型返回空响应,重试(${i + 1}/${maxRetries})…]\n`);
      reply = await request(tc, tools, turn);
    } else {
      events.notice("\n[思考耗尽输出预算,提示收敛后重试…]\n");
      session.messages.push({ role: "system", content: CONVERGE_HINT });
      const opts: RequestOpts = { effort: "low", maxTokens: envNum("DAO_EMPTY_RETRY_MAX_TOKENS", 256000) };
      let forcedReply: Reply | undefined;
      if (!forcingUnsupported.has(session)) {
        const forced = tools.filter((t) => FORCED_TOOLS.has(t.function.name));
        try {
          forcedReply = await request(tc, forced.length ? forced : tools, turn, { ...opts, forceToolCall: true });
        } catch (e) {
          if (signal?.aborted || e instanceof ModelUnavailable) throw e;
          forcingUnsupported.add(session);
          events.notice("\n[服务端不接受强制工具调用,回退成普通重试…]\n");
        }
      }
      reply = forcedReply ?? await request(tc, tools, turn, opts);
    }
    if (!isEmpty(reply.message)) return reply.message;
  }
  events.notice(reply.truncated
    ? "\n[强制工具调用+加大预算后仍是空响应,结束本轮]\n"
    : `\n[连续 ${maxRetries + 1} 次空响应,结束本轮]\n`);
  return undefined;
}

// ───────────────────────── 工具执行 ─────────────────────────

// plan 模式下不在本轮工具表里的调用直接拒绝(不派发、不审批);其它照常执行。结果按调用顺序返回。
async function runTools(tc: TurnCtx, calls: ToolCall[], tools: ApiTools): Promise<ToolMessage[]> {
  const { deps, session, events } = tc;
  const allowed = session.mode === "plan" ? new Set(tools.map((t) => t.function.name)) : undefined;
  const runnable = allowed ? calls.filter((c) => allowed.has(c.function.name)) : calls;
  for (const c of calls) if (!runnable.includes(c)) events.notice(`\n[plan 模式:拒绝 ${c.function.name}]\n`);
  const ran = runnable.length ? await deps.executeToolCalls(runnable, deps.registry, deps.ctx, deps.gate) : [];
  const byId = new Map(ran.map((m) => [m.tool_call_id, m]));
  const results: ToolMessage[] = [];
  for (const c of calls) {
    const m = byId.get(c.id) ?? (runnable.includes(c) ? undefined : {
      role: "tool" as const,
      tool_call_id: c.id,
      content: `工具 ${c.function.name} 在 plan 模式下不可用(只读+提方案)。方案设计好后用 ExitPlanMode 退出规划模式再改。`,
    });
    if (!m) continue;
    events.toolResult(c, m);
    results.push(m);
  }
  return results;
}

// 工具结果之后要追加的消息:图片(tool role 不收 content 数组,走 user)、编辑后诊断、轮数提醒。
async function afterTools(tc: TurnCtx, calls: ToolCall[], results: ToolMessage[], turn: number, maxTurns: number): Promise<ChatMessage[]> {
  const { deps, events, signal } = tc;
  const out: ChatMessage[] = [];
  const images = results
    .filter((m) => m.imageData)
    .map((m) => ({ type: "image_url" as const, image_url: { url: `data:${m.imageData!.mediaType};base64,${m.imageData!.base64}` } }));
  if (images.length) out.push({ role: "user", content: [...images, { type: "text", text: "[以上图片由 Read 工具读取,请基于图片内容回答用户的问题]" }] });

  const wrote = calls.some((c) => ["Write", "Edit", "NotebookEdit"].includes(c.function.name));
  if (deps.diagnose && wrote && !signal?.aborted) {
    const d = await deps.diagnose();
    if (d) {
      out.push({ role: "system", content: `[诊断:编辑后检查发现问题,请修复]\n${d}` });
      events.notice("\n[已注入编辑后诊断]\n");
    }
  }

  if (Number.isFinite(maxTurns) && turn === maxTurns - 5) {
    out.push({ role: "system", content: `[轮数提醒] 接近最大轮数(${turn + 1}/${maxTurns}),请尽快收敛并收尾(必要时逐条对照任务原文核实证据、或派 verify 子代理验证,再向用户汇报现状)。` });
    events.notice(`\n[轮数提醒:接近最大轮数 ${turn + 1}/${maxTurns}]\n`);
  }
  return out;
}

// ───────────────────────── 回合 ─────────────────────────

// 在已有的 session.messages 上跑一个用户回合,直到模型不再请求工具。
export async function runTurn(deps: TurnDeps): Promise<TurnOutcome> {
  try { return await runTurnInner(deps); }
  catch (error) {
    // 补齐悬空的 tool_call,否则下一次请求 400。有 durable 日志时按记录还原结果。
    const store = deps.ctx.durableStore;
    const scope = deps.ctx.toolScope ?? "root";
    try { deps.session.messages = repairToolPairs(deps.session.messages, store, scope); }
    catch { deps.session.messages = repairToolPairs(deps.session.messages); }
    if (store) {
      // 只有本回合停了;后台代理可能仍在执行工具。
      try { store.markInterruptedTools(scope); } catch { /* 保留原始错误 */ }
      try { await deps.onCheckpoint?.(); } catch { /* 存储不可用时修复后的历史仍留在内存 */ }
    }
    return deps.signal?.aborted
      ? { kind: "interrupted", reason: "user" }
      : { kind: "failed", error: error instanceof Error ? error : new Error(String(error)) };
  }
}

async function runTurnInner(deps: TurnDeps): Promise<TurnOutcome> {
  const { session, signal } = deps;
  const events = deps.events ?? plainEvents(deps.write);
  const tc: TurnCtx = { deps, session, events, signal, effort: deps.reasoningEffort ?? process.env.DAO_REASONING_EFFORT ?? "max" };
  const interrupted: TurnOutcome = { kind: "interrupted", reason: "user" };
  // 原地更新长期持有的 ctx(工具会对它赋值,如 EnterWorktree 改 cwd);signal 每回合按当前值覆盖。
  deps.ctx.sessionModel = session.model;
  if (signal) deps.ctx.signal = signal;
  else delete deps.ctx.signal;
  // 主会话默认不限轮数(靠压缩控制规模),子代理由调用方传入;DAO_MAX_TURNS 为硬上限。
  const maxTurns = deps.maxTurns ?? (Number(process.env.DAO_MAX_TURNS) || Infinity);
  let budgetWarned = false;

  for (let t = 0; t < maxTurns; t++) {
    if (signal?.aborted) return interrupted;

    // 成本超阈值:提醒一次;DAO_MAX_BUDGET_HARD=1 才硬停。
    if (session.overBudget()) {
      if (!budgetWarned) { budgetWarned = true; events.notice(`\n[成本提醒] 本会话累计约 ¥${session.costCNY().toFixed(2)},已超阈值 ¥${session.budgetCNY}。\n`); }
      if (process.env.DAO_MAX_BUDGET_HARD === "1") { events.notice(`[已达硬预算上限,停止]\n`); return { kind: "failed", error: new Error("已达硬预算上限") }; }
    }
    // 轮内主动压缩(首轮入口大小已由回合间压缩兜过)。
    if (t > 0 && deps.compact && deps.shouldCompact?.()) {
      events.notice("\n[轮内接近上限,自动压缩…]\n");
      await deps.compact();
    }

    // 边界注入:这里是唯一允许异步来源改写 session.messages 的地方。
    await deps.onBoundary?.();
    if (signal?.aborted) return interrupted;
    for (const n of deps.drainMcpNotices?.() ?? []) {
      events.notice(`\n[MCP] ${n}\n`);
      session.messages.push({ role: "system", content: n });
    }
    for (const n of deps.drainEnvNotices?.() ?? []) session.messages.push({ role: "system", content: n });

    // 请求模型(空响应则恢复)。
    const tools = apiToolsForMode(deps.registry, session.mode, getLang());
    let assistant: AssistantMessage;
    try {
      const reply = await request(tc, tools, t);
      assistant = reply.message;
      if (isEmpty(assistant)) {
        // abort 时 client 会优雅返回空消息,不能当成"模型空响应"去重试。
        if (signal?.aborted) return interrupted;
        const recovered = await recoverEmpty(tc, tools, t, reply);
        if (recovered === "aborted") return interrupted;
        if (!recovered) return { kind: "failed", error: new Error("模型持续空响应") };
        assistant = recovered;
      }
    } catch (e) {
      if (!(e instanceof ModelUnavailable)) throw e;
      // 体面停下:上下文、todo、后台任务都保留,由调用方展示错误(交互态暂停会话,headless 结束)。
      events.notice(`\n[${e.message}。已停止本轮,已有进展和上下文都保留,可稍后重新发送消息继续,或用 /account 切换账号。]\n`);
      return { kind: "failed", error: e };
    }

    // 执行用原始 assistant(dispatch 报错信息不变),落库用清洗后的版本。
    const calls = assistant.tool_calls ?? [];
    session.messages.push(sanitizeForHistory(assistant));

    if (calls.length === 0) {
      await deps.onCheckpoint?.();
      if (signal?.aborted) return interrupted;
      // 收尾前再过一次边界:有新输入/后台结果就继续;最后一个可用轮只 peek。
      const more = await deps.onBoundary?.(t + 1 < maxTurns ? undefined : "peek");
      if (signal?.aborted) return interrupted;
      if (more) continue;
      return { kind: "completed" };
    }

    // durable 模式下执行前先落盘(崩溃后可按日志判断哪些工具已执行)。
    if (deps.ctx.durableStore) await deps.onCheckpoint?.();
    // 模型答完、执行前被取消:每个 tool_call 必须配一条结果,否则下次请求 400。
    if (signal?.aborted) {
      session.messages.push(...calls.map((c): ToolMessage => ({ role: "tool", tool_call_id: c.id, content: "[已取消] 用户中断本回合,未执行该工具。" })));
      await deps.onCheckpoint?.();
      return interrupted;
    }

    const results = await runTools(tc, calls, tools);
    session.messages.push(...results);
    session.messages.push(...await afterTools(tc, calls, results, t, maxTurns));
    await deps.onCheckpoint?.();
  }
  events.notice("\n[已达最大轮数,停止]\n");
  return { kind: "failed", error: new Error("已达最大轮数") };
}
