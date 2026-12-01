// 会话类斜杠命令:清空/压缩/用量/恢复/分支/命名/回退/导出/复制/备注/会话信息/审计/恢复决定/退出。
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { todoStore } from "../tools/todo_store.js";
import { sanitizeHistoryForResume } from "../agent/loop.js";
import { withCurrentSystemPrompt } from "../session/resume_prompt.js";
import { createSessionStore, loadState, listSessions, firstUserExcerpt } from "../session/log.js";
import { formatCacheReport } from "../session/cache_audit.js";
import { summarizeToolTrace, formatToolReport } from "../tools/tool_audit.js";
import { summarizePermTrace, formatPermReport } from "../permissions/perm_audit.js";
import { readAllSkillTraces, summarizeSkillTrace, formatSkillReport } from "../skills/skill_audit.js";
import { decideRecovery } from "../session/recovery.js";
import type { ChatMessage } from "../client/types.js";
import type { TranscriptItem } from "../tui/app/types.js";
import type { SlashCommand, SlashDeps } from "./slash.js";

// 续跑时,把历史消息重建成可见的 transcript(只回放 user/assistant 文本;工具细节在日志里)。
export function transcriptFromMessages(messages: ChatMessage[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  let id = 1;
  for (const m of messages) {
    if (m.role === "user" && typeof m.content === "string") out.push({ id: id++, kind: "user", text: m.content });
    else if (m.role === "assistant" && typeof m.content === "string" && m.content.trim())
      out.push({ id: id++, kind: "assistant", text: m.content });
  }
  return out;
}

// /recovery:列出未决工具与后台任务;resolve/decide 记录用户的核实决定。
function recoveryCommand(deps: SlashDeps, line: string): string {
  const { session, state, backgroundRuntime, workspaceRoot } = deps;
  const store = state.store.durable;
  if (!store) return "当前会话没有持久恢复存储。";
  const [, verb, scope, id, ...rest] = line.trim().split(/\s+/);
  const recordDecision = (text: string) => {
    session.messages.push({ role: "user", content: `[用户恢复决定] ${text}` });
    state.store.saveState({ cwd: workspaceRoot, model: session.model, title: store.state()?.title, taskTitle: store.state()?.taskTitle, messages: session.messages, usage: { ...session.usage } });
  };
  if (verb === "resolve") {
    store.atomic(() => { store.resolveTool(scope ?? "", id ?? "", rest.join(" ")); recordDecision(line); });
    return "已记录核实决定；请发送下一条指令继续。";
  }
  if (verb === "decide") {
    const usage = decideRecovery(store, backgroundRuntime, scope ?? "", id ?? "", rest.join(" "), () => recordDecision(line));
    return usage ?? "已记录该任务的核实结果；请发送下一条指令继续。";
  }
  return JSON.stringify({ tasks: backgroundRuntime.snapshots(), unresolved: store.unresolved().map((r) => ({ scope: r.scope, id: r.id, tool: r.name, args: r.args })) }, null, 2)
    + "\n核实未决工具：/recovery resolve <scope> <toolCallId> <核实决定>；核实 unknown 或确认已中断的后台任务：/recovery decide <taskId> <completed|failed|canceled> <核实证据>";
}

export function sessionCommands(deps: SlashDeps): SlashCommand[] {
  const { session, state } = deps;
  return [
    {
      name: "clear", help: "cmd.clear", pauses: true,
      run: async () => {
        deps.scheduler.reset();
        session.clear();
        todoStore.reset();
        state.taskTitle = undefined; // 只清自动摘录,保留 /rename 的手动标题。
        deps.persist();
        return { handled: true, output: "已清空对话(保留系统设定)" };
      },
    },
    { name: "compact", help: "cmd.compact", pauses: true, run: async () => ({ handled: true, compact: true }) },
    // TODO(跨会话 usage 聚合,先不做):现 /cost 只给【本会话】token+命中率。跨会话趋势未做;
    //   数据已在各会话 cache.jsonl 里,可加个 `dao usage` 脚本聚合,非核心。
    { name: "cost", help: "cmd.cost", run: async () => ({ handled: true, output: session.usageSummary() }) },
    {
      name: "resume", help: "cmd.resume", pauses: "withArgs",
      run: async (_args, line) => {
        const { sessionsDir, scheduler, taskManager, processManager } = deps;
        const id = line.trim().split(/\s+/)[1];
        // P3-29 秒列:只读轻量 meta(不解析整份 state.json),并按最近更新排序。
        const metas = listSessions(sessionsDir);
        if (metas.length === 0) return { handled: true, output: "本工作区无历史会话。" };
        if (!id) return { handled: true, output: `历史会话(${metas.length}):\n` + metas.slice(0, 15).map((m) => `  ${m.id}${m.title ?? m.summary ? ` — ${m.title ?? m.summary}` : ""}${m.done ? "" : " ·未完成"}`).join("\n") + "\n用 /resume <会话id> 载入其上下文。" };
        const st = loadState(sessionsDir, id);
        if (!st) return { handled: true, output: `未找到会话:${id}(/resume 看列表)` };
        // 恢复原会话身份；先保存当前会话，再转移 owner 与运行时。
        if (id === state.store.id) return { handled: true, output: "当前已在此会话。" };
        if (taskManager.running().length) return { handled: true, output: "仍有子代理运行，请先停止后再切换。" };
        scheduler.pause(); await scheduler.settled(); deps.persist();
        const next = createSessionStore(sessionsDir, id, { cwd: deps.workspaceRoot, durable: true });
        processManager.detach(); taskManager.clearRestored();
        scheduler.reset(); state.store.close?.(); state.store = next;
        session.messages = withCurrentSystemPrompt(st.storageVersion === 2 ? st.messages : sanitizeHistoryForResume(st.messages), deps.systemPrompt);
        session.setModel(st.model); Object.assign(session.usage, st.usage); state.sessionTitle = st.title;
        state.taskTitle = st.taskTitle ?? firstUserExcerpt(st.messages);
        await deps.bindStore(next); state.exitSessionId = next.id;
        deps.persist(); scheduler.recover();
        // 重放末段对话作回顾,让用户一眼看到"上次做到哪"(只取文本 user/assistant,末 6 条)。
        const tail = transcriptFromMessages(st.messages).slice(-6);
        const resumeItems: TranscriptItem[] = tail.length
          ? [{ id: 0, kind: "notice", text: `── 会话 ${id} 最近对话(共 ${st.messages.length} 条消息,显示末 ${tail.length} 条)──` }, ...tail]
          : [];
        return { handled: true, output: `✓ 已恢复会话 ${id}，继续写入原会话。`, clearTranscript: true, resumeItems };
      },
    },
    {
      name: "rewind", help: "cmd.rewind", pauses: true,
      run: async (_args, line) => {
        const arg = line.trim().split(/\s+/)[1];
        const userIdx = session.messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
        if (userIdx.length === 0) return { handled: true, output: "本会话还没有可回退的节点。" };
        if (!arg) {
          const list = userIdx.map((idx, n) => {
            const c = session.messages[idx]!.content;
            return `  ${n + 1}. ${(typeof c === "string" ? c : "").replace(/\n/g, " ").slice(0, 60)}`;
          });
          return { handled: true, output: `回退节点(到第几条用户消息【之前】):\n${list.join("\n")}\n用 /rewind <序号> 截断对话` };
        }
        const n = Number(arg);
        if (!Number.isInteger(n) || n < 1 || n > userIdx.length) return { handled: true, output: `序号越界(1–${userIdx.length})` };
        session.messages = session.messages.slice(0, userIdx[n - 1]); // 丢弃该用户消息及其后
        return { handled: true, output: `已回退到第 ${n} 条用户消息之前(现 ${session.messages.length} 条消息)。只回退对话,不改文件。`, clearTranscript: true };
      },
    },
    {
      name: "branch", help: "cmd.branch", pauses: true,
      run: async (_args, line) => {
        const label = line.trim().split(/\s+/).slice(1).join(" ");
        const b = createSessionStore(deps.sessionsDir); // 新会话 id
        b.saveState({ cwd: deps.workspaceRoot, model: session.model, title: label || undefined, taskTitle: state.taskTitle, messages: session.messages, backgroundWait: deps.backgroundRuntime.waiting, usage: { ...session.usage } });
        return { handled: true, output: `已把当前会话快照分支为 ${b.id}${label ? `(${label})` : ""}。\n切到该分支上下文:/resume ${b.id}(当前会话不受影响)` };
      },
    },
    {
      name: "rename", help: "cmd.rename",
      run: async (_args, line) => {
        const title = line.trim().split(/\s+/).slice(1).join(" ").trim();
        if (!title) return { handled: true, output: `用法:/rename <标题>${state.sessionTitle ? `(当前:${state.sessionTitle})` : ""}` };
        state.sessionTitle = title;
        deps.persist();
        return { handled: true, output: `会话已命名:${title}` };
      },
    },
    {
      name: "export", help: "cmd.export",
      run: async () => {
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const dir = path.join(deps.workspaceRoot, ".dao", "exports");
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `session-${ts}.md`);
        const md = session.messages
          .map((m) => `## ${m.role}\n\n${typeof m.content === "string" ? m.content : JSON.stringify(m.content, null, 2)}`)
          .join("\n\n---\n\n");
        writeFileSync(file, md);
        return { handled: true, output: `已导出对话 → ${file}(${session.messages.length} 条消息)` };
      },
    },
    {
      name: "copy", help: "cmd.copy",
      run: async () => {
        const last = [...session.messages].reverse().find((m) => m.role === "assistant" && typeof m.content === "string" && (m.content as string).trim());
        if (!last) return { handled: true, output: "没有可复制的回答。" };
        const text = last.content as string;
        const cmd = process.platform === "darwin" ? "pbcopy" : process.platform === "win32" ? "clip" : "xclip -selection clipboard";
        try { execSync(cmd, { input: text }); return { handled: true, output: `已复制最后一条回答到剪贴板(${text.length} 字)。` }; }
        catch { return { handled: true, output: "复制失败(未找到剪贴板工具:macOS 用 pbcopy,Linux 装 xclip)。" }; }
      },
    },
    {
      name: "btw", help: "cmd.btw", pauses: true,
      run: async (_args, line) => {
        const note = line.trim().split(/\s+/).slice(1).join(" ").trim();
        if (!note) return { handled: true, output: "用法:/btw <随手备注>(加入上下文供模型参考,不触发动作)" };
        session.messages.push({ role: "system", content: `[用户备注] ${note}` });
        return { handled: true, output: "已记入上下文(下次回复时模型会看到)。" };
      },
    },
    {
      name: "session", help: "cmd.session",
      run: async () => {
        const { store } = state;
        const title = state.sessionTitle ? state.sessionTitle : "(未命名,用 /rename 命名)";
        const cachePath = path.join(store.dir, "cache.jsonl");
        return { handled: true, output:
          `会话 · ${store.id}\n` +
          `  标题:${title}\n` +
          `  目录:${store.dir}\n` +
          `  工作区:${deps.workspaceRoot}\n` +
          `  模型:${session.model} · 权限:${deps.getMode()}\n` +
          `  消息:${session.messages.length} 条\n` +
          `  缓存审计:${cachePath}(/audit cache 查看)` };
      },
    },
    {
      name: "audit", help: "cmd.audit",
      run: async (_args, line) => {
        const { store } = state;
        const parts = line.trim().split(/\s+/);
        const sub = parts[1];
        const id = parts[2];
        const dir = id ? path.join(deps.sessionsDir, id) : store.dir;
        const valid = ["tools", "perms", "cache", "skills", "all"];
        if (!sub || !valid.includes(sub)) return { handled: true, output: `用法:/audit <tools|perms|cache|skills|all> [会话id]\n默认审当前会话(${store.id})。` };
        const readJsonl = (file: string): Record<string, unknown>[] => {
          try {
            return readFileSync(path.join(dir, file), "utf8").trim().split("\n").filter(Boolean)
              .flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
          } catch { return []; }
        };
        const sections: string[] = [];
        const want = (k: string) => sub === "all" || sub === k;
        if (want("tools")) sections.push(formatToolReport(summarizeToolTrace(readJsonl("tool-trace.jsonl") as never)));
        if (want("perms")) sections.push(formatPermReport(summarizePermTrace(readJsonl("perm-trace.jsonl") as never)));
        if (want("cache")) sections.push(formatCacheReport(readJsonl("cache.jsonl") as never));
        if (want("skills")) sections.push(formatSkillReport(summarizeSkillTrace(readAllSkillTraces(deps.sessionsDir))));
        const head = `审计 · 会话 ${id ?? store.id} · 目录 ${dir}\n`;
        return { handled: true, output: head + sections.join("\n\n") };
      },
    },
    {
      name: "recovery", help: "cmd.recovery", pauses: "withArgs", hidden: true,
      run: async (_args, line) => ({ handled: true, output: recoveryCommand(deps, line) }),
    },
    {
      name: "exit", aliases: ["quit"], help: "cmd.exit", pauses: true,
      run: async (_args, line) => {
        if (line.trim().slice(1).split(/\s+/)[0] === "quit" && line.includes("--keep-background")) {
          state.keepBackgroundOnExit = true;
          return { handled: true, exit: true };
        }
        return { handled: true, exit: true, output: "再见。" };
      },
    },
  ];
}
