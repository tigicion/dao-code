import { z } from "zod";
import { defineTool } from "./types.js";
import { runAsyncAgentLifecycle } from "../agent/agent_lifecycle.js";
import { getAgentModel } from "../config/model_selection.js";

function randomAgentId(): string {
  return `agent-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

// 并发上限:同一个 taskManager 下最多 N 个子代理同时执行,超出的排队(已注册、可被 JobStop 取消)。
type Slots = { running: number; waiters: (() => void)[] };
const slotsByManager = new WeakMap<object, Slots>();
function slotsFor(key: object): Slots {
  let s = slotsByManager.get(key);
  if (!s) { s = { running: 0, waiters: [] }; slotsByManager.set(key, s); }
  return s;
}
// 拿到空位返回 true;排队期间被取消返回 false(不占位)。
function acquire(s: Slots, limit: number, signal: AbortSignal): Promise<boolean> {
  if (s.running < limit) { s.running++; return Promise.resolve(true); }
  return new Promise((resolve) => {
    const take = () => { signal.removeEventListener("abort", onAbort); s.running++; resolve(true); };
    const onAbort = () => { s.waiters = s.waiters.filter((w) => w !== take); resolve(false); };
    s.waiters.push(take);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function release(s: Slots): void {
  s.running--;
  s.waiters.shift()?.();
}

/** 子代理等并发槽位时的进度摘要;任务列表据此显示排队。 */
export const QUEUED_SUMMARY = "排队中";

const END_TURN_ZH = "不要自己重做已交给子代理的事;把与它无关的工作做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。";
const END_TURN_EN = "Do not redo work you handed to the subagent; finish unrelated work, give a one-line status, then end your turn; results arrive as a new message. Do not wait or poll.";

export const agentTool = defineTool({
  name: "Agent",
  description:
    "把一件自包含的独立任务交给后台子代理:它在自己的上下文里用同样的工具跑完,只把最终结果作为新消息发回给你。" +
    "它看不到当前对话,prompt 要写全背景、文件路径和要它回报什么。要并行就在同一条消息里多次调用。" +
    `派出后${END_TURN_ZH}` +
    "读具体文件、搜一个符号这类一两步的事直接自己做,不要派子代理。调查/定位类结果直接采用,不要自己再查一遍;只有子代理改了代码时,才自己复核关键结论(看 diff、跑测试)。" +
    "agent_type 见系统提示的可用子代理类型,省略为 general-purpose。",
  descriptionEn:
    "Hand a self-contained, independent task to a background subagent: it runs with the same tools in its own context and sends only its final result back to you as a new message. " +
    "It cannot see this conversation, so the prompt must include the background, file paths and what to report. To parallelize, call this several times in one message. " +
    `After dispatching: ${END_TURN_EN} ` +
    "Do one- or two-step things yourself (reading a known file, finding a symbol) instead of dispatching. Use investigation/lookup results as-is instead of re-checking them yourself; only when the subagent changed code, verify key conclusions (read the diff, run tests). " +
    "agent_type: see the available subagent types in the system prompt; defaults to general-purpose.",
  capability: "plan",
  approval: "auto",
  schema: z.object({
    description: z.string().min(1).max(60).describe("3–5 个词的任务简述,用于展示"),
    prompt: z.string().min(1).describe("完整、自包含的任务说明:背景、目标、文件路径、要回报什么"),
    agent_type: z.string().optional().describe("子代理类型(见系统提示的可用子代理类型);省略为 general-purpose"),
  }),
  handler: async (args, ctx) => {
    // 子代理的工具池里本就没有 Agent,这里是第二道防线。
    if ((ctx.subagentDepth ?? 0) >= 1) {
      return "子代理内不能再派子代理(不支持嵌套)。请自己完成这件事,或在结论里说明需要继续的部分。";
    }
    const runAgent = ctx.runAgent;
    const tm = ctx.taskManager;
    if (!runAgent || !tm) return "当前环境不支持子代理。";

    const defs = ctx.agentDefinitions ?? [];
    const type = args.agent_type ?? "general-purpose";
    const agentDef = defs.find((d) => d.agentType === type);
    if (!agentDef) return `未知子代理类型「${type}」。可用:${defs.map((d) => d.agentType).join(", ") || "(无)"}。`;

    const agentId = randomAgentId();
    const bg = tm.registerAsyncAgent({ agentId, description: args.description });
    const limit = Number(process.env.DAO_MAX_PARALLEL_AGENTS) || 10;
    const slots = slotsFor(tm);
    const queued = slots.running >= limit;

    if (queued) tm.emitFromTask(bg.agentId, QUEUED_SUMMARY, "progress", bg.runId);
    void (async () => {
      if (!(await acquire(slots, limit, bg.abortController.signal))) {
        tm.update(bg.agentId, { status: "canceled", result: "排队中被取消,未开始执行。" }, bg.runId);
        return;
      }
      if (queued) tm.emitFromTask(bg.agentId, "开始执行", "progress", bg.runId);
      try {
        await runAsyncAgentLifecycle({
          taskId: bg.agentId, runId: bg.runId, agentId,
          agentType: agentDef.agentType,
          isBuiltInAgent: agentDef.source === "built-in",
          prompt: args.prompt,
          model: getAgentModel(agentDef.model, ctx.sessionModel),
          makeStream: () => runAgent({
            agentDef,
            promptMessages: [{ role: "user", content: args.prompt }],
            override: { abortController: bg.abortController, agentId },
            description: args.description,
          }),
          taskManager: tm,
          abortSignal: bg.abortController.signal,
        });
      } finally {
        release(slots);
      }
    })();

    const queueNote = queued ? `(排队中:已有 ${slots.running} 个在运行)` : "";
    return `已在后台启动子代理 ${bg.agentId}(${args.description})${queueNote}。${END_TURN_ZH}`;
  },
});
