// 后台任务(子代理 / Monitor / 后台 shell)的统一查询:无 id 列出全部,有 id 看状态与增量输出。
// 完成会自动作为新消息送达,这里只用于用户询问进度或具体排查。
import { z } from "zod";
import { defineTool } from "./types.js";
import { processManager } from "./process_manager.js";
import { msg } from "./lang.js";
import type { ChatMessage } from "../client/types.js";
import type { TaskManager } from "../agent/tasks.js";
import { isTerminal } from "../agent/background_types.js";
import { QUEUED_SUMMARY } from "./agent.js";

function trunc(s: string, n = 500): string {
  return s.length > n ? `${s.slice(0, n)}…(截断)` : s;
}
function textOf(content: string | { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.filter((p): p is { type: "text"; text: string } => p.type === "text").map((p) => p.text).join(" ");
}
// 子代理的一条消息渲染成一行摘要;不值得展示的返回 null。
function renderMessage(m: ChatMessage): string | null {
  if (m.role === "assistant") {
    const parts: string[] = [];
    if (m.content) parts.push(trunc(m.content));
    for (const tc of m.tool_calls ?? []) parts.push(`[调用 ${tc.function.name}] ${trunc(tc.function.arguments)}`);
    return parts.length ? parts.join("\n") : null;
  }
  if (m.role === "tool") {
    const text = textOf(m.content).trim();
    return text ? `[结果] ${trunc(text)}` : null;
  }
  if (m.role === "user") {
    const text = textOf(m.content).trim();
    return text ? `[追加消息] ${trunc(text)}` : null;
  }
  return null;
}

// 子代理消息的增量游标:按任务对象保存,任务被回收后自动释放。
const cursors = new WeakMap<object, number>();
// 后台 shell:running 且无新输出时 30 秒内重复查询直接挡回,防止刷屏。
const lastPollAt = new Map<string, number>();
// 单次返回的 stdout/stderr 上限,超出保留首尾。
const POLL_CHAR_CAP = 20_000;
function truncateOutput(text: string, label: string): string {
  if (text.length <= POLL_CHAR_CAP) return text;
  const head = Math.floor(POLL_CHAR_CAP * 0.6);
  const tail = POLL_CHAR_CAP - head;
  return `${text.slice(0, head)}\n…[${label}共 ${text.length} 字符,已截断,中间省略 ${text.length - POLL_CHAR_CAP} 字符]…\n${text.slice(-tail)}`;
}

function shellOutput(id: string): string {
  const r = processManager.poll(id);
  if (r.status === "running" && !r.stdout.trim() && !r.stderr.trim()) {
    const now = Date.now();
    const last = lastPollAt.get(id) ?? 0;
    lastPollAt.set(id, now);
    return now - last < 30_000
      ? msg("刚查过(不到 30s),无新输出;完成后会自动送达,不要再查。", "Just checked (<30s ago), no new output; completion arrives automatically, don't check again.")
      : msg("仍在运行,暂无新输出;完成后会自动送达。", "Still running, no new output; completion arrives automatically.");
  }
  lastPollAt.delete(id);
  const parts: string[] = [msg(`状态:${r.status}`, `Status: ${r.status}`)];
  if (r.stdout.trim()) parts.push(truncateOutput(r.stdout.trimEnd(), "stdout"));
  if (r.stderr.trim()) parts.push(`[stderr]\n${truncateOutput(r.stderr.trimEnd(), "stderr")}`);
  if (r.status === "exited") parts.push(`[exit ${r.exitCode ?? ""}${r.signal ? ` signal ${r.signal}` : ""}]`);
  return parts.join("\n");
}

/** 本会话后台任务一行一项(JobOutput 与 /tasks 共用);排队中的子代理标为 queued。onlyActive 只列未结束的。 */
export function jobRows(tm: TaskManager | undefined, onlyActive = false): string[] {
  const agents = (tm?.all() ?? []).filter((t) => !onlyActive || !isTerminal(t.status));
  const shells = processManager.list().filter((p) => !onlyActive || p.status === "running");
  return [
    ...agents.map((t) => `${t.status === "running" && t.summary === QUEUED_SUMMARY ? "queued" : t.status}  ${t.id}  ${t.kind === "agent" ? "subagent" : "task"}  ${t.description}`),
    ...shells.map((p) => `${p.status}  ${p.id}  shell  ${p.command}`),
  ];
}

export const jobOutputTool = defineTool({
  name: "JobOutput",
  description:
    "查看后台任务(Agent 派出的子代理、Monitor、Bash background=true 的进程)。不传 id 列出全部任务及状态;传 id 看该任务的状态和自上次查看以来的新输出(子代理是中间消息,shell 是新增 stdout/stderr),结束的子代理附最终结果。" +
    "任务完成会自动作为新消息送达,不需要用它等结果;只在用户询问进度或需要具体排查时调用,不要循环调用。shell 单次输出各截断到 2 万字符,完整日志在 .dao/bg/<id>/ 下。",
  descriptionEn:
    "Inspect background jobs (subagents from Agent, Monitor, Bash background=true processes). Without id: list all jobs and their status; with id: that job's status and new output since you last looked (subagent intermediate messages, or new shell stdout/stderr), plus the final result for a finished subagent. " +
    "Completion arrives automatically as a new message, so never use this to wait; call it only when the user asks about progress or for a concrete investigation, and don't loop it. Shell output is capped at 20K chars each; full logs live under .dao/bg/<id>/.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    id: z.string().min(1).optional().describe("任务 id(Agent / Bash / Monitor 返回的);省略则列出全部"),
  }),
  handler: async (args, ctx) => {
    const tm = ctx.taskManager;
    if (!args.id) {
      const rows = jobRows(tm);
      return rows.length ? rows.join("\n") : msg("没有后台任务。", "No background jobs.");
    }
    const t = tm?.get(args.id);
    if (t) {
      const lines = [msg(`状态: ${t.status}`, `Status: ${t.status}`)];
      const all = t.messages ?? [];
      const from = cursors.get(t) ?? 0;
      cursors.set(t, all.length);
      const fresh = all.slice(from).map(renderMessage).filter((l): l is string => l !== null);
      lines.push(...fresh);
      if (t.result) lines.push(msg(`结果:\n${t.result}`, `Result:\n${t.result}`));
      if (t.error) lines.push(msg(`报错:\n${t.error}`, `Error:\n${t.error}`));
      if (lines.length === 1) lines.push(msg("自上次查看以来没有新消息;完成后会自动送达。", "No new messages since you last looked; completion arrives automatically."));
      return lines.join("\n");
    }
    if (processManager.list().some((p) => p.id === args.id)) return shellOutput(args.id);
    return msg(`未找到后台任务 ${args.id}。`, `No background job ${args.id}.`);
  },
});
