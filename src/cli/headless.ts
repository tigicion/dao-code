// 一次性(headless)运行:argv 提示词或管道 stdin 全文作为一条用户消息,跑完即退出。
import { SessionScheduler } from "../agent/session_scheduler.js";
import { sanitizeHistoryForResume } from "../agent/loop.js";
import { withCurrentSystemPrompt } from "../session/resume_prompt.js";
import { createSessionStore, findResumable, loadState, resumeFailure } from "../session/log.js";
import { runHooks } from "../hooks/hooks.js";
import type { Runtime } from "./runtime.js";
import { t } from "../i18n/i18n.js";

/** 读完 stdin(直到 EOF)作为一次性提示;首尾空白去掉,空输入返回 ""。
 *  stdin 是终端(如 `dao > log`)时先在 stderr 提示正在等输入,免得看起来卡住。 */
export async function readStdinPrompt(input: NodeJS.ReadableStream & { isTTY?: boolean }, hint: (s: string) => void = (s) => process.stderr.write(s)): Promise<string> {
  if (input.isTTY) hint(`${t("headless.stdinTty")}\n`);
  let text = "";
  for await (const chunk of input) text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  return text.trim();
}

// 一次性调用(含 eval 每次跑)也建 session store + 全部审计 sink(与交互态同一套),
// 落一份完整结构化 trace(state.json 全量 messages + cache/tool/perm/skill 各 trace jsonl)供事后分析。
export async function runHeadless(rt: Runtime, prompt: string, write: (s: string) => void = (s) => process.stdout.write(s)): Promise<void> {
  const { session, opts, workspaceRoot, sessionsDir, backgroundRuntime } = rt;
  const previous = opts.continue ? (opts.resumeId ? loadState(sessionsDir, opts.resumeId) : findResumable(sessionsDir, workspaceRoot)) : null;
  // 指名续写却读不到:报错退出,不悄悄另起新会话。
  if (opts.continue && opts.resumeId && !previous) throw new Error(resumeFailure(sessionsDir, opts.resumeId));
  if (previous) {
    session.messages = withCurrentSystemPrompt(sanitizeHistoryForResume(previous.messages), rt.systemPrompt);
    session.setModel(previous.model);
    Object.assign(session.usage, previous.usage);
  }
  const store = createSessionStore(sessionsDir, previous?.id);
  await rt.bindStore(store);
  // hook:SessionStart 注入 + UserPromptSubmit 裁决 + SessionEnd(与交互态同等防护;一次性运行同样触发 SessionEnd)。
  await rt.injectSessionStart();
  const up = await rt.gateUserPrompt(prompt);
  if (up.blocked) { write(`[提交被 hook 阻止] ${up.reason || ""}\n`); return; }
  session.addUser(prompt);
  // 无人值守强提醒:交互式命令(如 7z 不带 -p、ssh 需要密码)会卡住等待输入,永远不会返回。
  session.messages.push({ role: "system", content: "[headless 提醒] 当前为无人值守模式,不会有用户在终端输入。所有命令必须是非交互式的——用参数或管道传入所需输入(如 7z -p<密码>、echo <密码> | 7z x),不要让命令等待 stdin。交互式命令会永久卡住。" });
  if (up.additionalContext) session.messages.push({ role: "system", content: `[hook 注入的上下文]\n${up.additionalContext}` });
  // 每个工具轮落一次盘,回合中途异常不丢已成功的步骤。
  const checkpoint = () =>
    store.saveState({ cwd: workspaceRoot, model: session.model, messages: session.messages, backgroundWait: backgroundRuntime.waiting, usage: { ...session.usage } });
  const scheduler = new SessionScheduler({
    runtime: backgroundRuntime, session, save: checkpoint, notice: write, user: async () => {},
    run: (signal, onBoundary) => rt.runMainTurn({ write, onCheckpoint: checkpoint, signal, onBoundary }),
  });
  rt.state.scheduler = scheduler;
  scheduler.recover();
  scheduler.submit(prompt);
  await scheduler.finished();
  if (scheduler.lastError) throw scheduler.lastError;
  scheduler.close();
  await runHooks(rt.hooks, "SessionEnd", { cwd: workspaceRoot });
  checkpoint();
  store.markDone();
  if (session.usage.promptTokens > 0) write(`\n${session.usageSummary()}\n`);
}
