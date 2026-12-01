// 交互运行:Ink TUI。会话续写、存储、调度器与 App 依赖在这里装配;命令与回合共用 Runtime。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { SessionScheduler } from "../agent/session_scheduler.js";
import { sanitizeHistoryForResume } from "../agent/loop.js";
import { plainEvents, type TurnEvents } from "../tui/render.js";
import { withCurrentSystemPrompt } from "../session/resume_prompt.js";
import { createSessionStore, logEvents, findResumable, loadState, listSessions, firstUserExcerpt } from "../session/log.js";
import { auditEnabled } from "../session/audit_switch.js";
import { LONG_TASK_DIRECTIVE, LONG_TASK_DIRECTIVE_EN } from "../prompt/system_prompt.js";
import { createSlashCommands } from "../commands/slash.js";
import { transcriptFromMessages } from "../commands/session_cmds.js";
import { fetchModelIds } from "../config/model_catalog.js";
import { runHooks } from "../hooks/hooks.js";
import { readGitHead } from "../git_head.js";
import { notify } from "../tui/notifier.js";
import { runInkApp } from "../tui/app/run.js";
import { walkFiles } from "../tools/walk.js";
import { VERSION } from "../version.js";
import type { AppDeps, TranscriptItem } from "../tui/app/types.js";
import type { Runtime } from "./runtime.js";

export interface InteractiveOptions {
  welcome: AppDeps["welcome"];
  /** 首启 onboarding 已展示过 banner。 */
  firstRun: boolean;
}

// 续写:给了明确 id(dao -c <id>)就精确续写那一个会话;没给才退回"最近一个可续写的会话"。
function resumePrevious(rt: Runtime): { resumeId?: string; items: TranscriptItem[]; title?: string; taskTitle?: string } {
  const { session, opts } = rt;
  if (!opts.continue) return { items: [] };
  const prev = opts.resumeId ? loadState(rt.sessionsDir, opts.resumeId) : findResumable(rt.sessionsDir, rt.workspaceRoot);
  if (!prev) {
    // 给了明确 id 但没找到:提示一下,而不是静默从零开始,让人误以为续上了。
    return { items: opts.resumeId ? [{ id: 0, kind: "notice", text: `[未找到会话 ${opts.resumeId},本次将开始新会话]` }] : [] };
  }
  // 清洗一遍再装载:防止磁盘上的旧历史里混进过半截/非法 JSON 的 tool_call(下一轮请求会撞 400)。
  session.messages = withCurrentSystemPrompt(prev.storageVersion === 2 ? prev.messages : sanitizeHistoryForResume(prev.messages), rt.systemPrompt);
  if (prev.backgroundWait && prev.storageVersion !== 2) session.messages.push({ role: "system", content: "[旧等待未恢复] 上次会话等待的后台执行未被本进程接管,请重新确认任务状态。" });
  session.setModel(prev.model);
  session.usage.promptTokens += prev.usage.promptTokens;
  session.usage.completionTokens += prev.usage.completionTokens;
  session.usage.cacheHitTokens += prev.usage.cacheHitTokens;
  session.usage.cacheMissTokens += prev.usage.cacheMissTokens;
  const recap = transcriptFromMessages(prev.messages);
  recap.unshift({ id: 0, kind: "notice", text: prev.backgroundWait ? "[已恢复上次会话;旧后台等待未恢复,请重新确认任务状态]" : "[已恢复上次会话]" });
  return { resumeId: prev.id, items: recap.map((it, i) => ({ ...it, id: i + 1 })), title: prev.title, taskTitle: prev.taskTitle };
}

// @文件补全的文件缓存:启动时遍历一次工作区(上限 5000,沿用 walkFiles 的忽略规则)。
async function scanFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (const { rel } of walkFiles(root)) {
      files.push(rel);
      if (files.length >= 5000) break;
    }
  } catch {}
  return files;
}

export async function runInteractive(rt: Runtime, { welcome, firstRun }: InteractiveOptions): Promise<void> {
  const { session, state, workspaceRoot, backgroundRuntime, accounts, skillOps } = rt;
  const write = (s: string) => process.stdout.write(s);
  rt.silenceSubagents();
  const fileCache = await scanFiles(workspaceRoot);
  const resumed = resumePrevious(rt);
  await rt.bindStore(createSessionStore(rt.sessionsDir, resumed.resumeId, { cwd: workspaceRoot, durable: true }));
  state.exitSessionId = state.store.id; // 退出时给 resume 提示
  try {
    if (auditEnabled(process.env, "SKILL")) {
      writeFileSync(path.join(state.store.dir, "skills-catalog.json"),
        JSON.stringify(rt.skills.map((s) => ({ name: s.name, description: s.description, whenToUse: s.whenToUse ?? "" }))));
    }
  } catch { /* 快照失败不影响 */ }
  state.sessionTitle = state.store.durable?.state()?.title ?? resumed.title; // /rename 设置
  state.taskTitle = state.store.durable?.state()?.taskTitle ?? resumed.taskTitle ?? firstUserExcerpt(session.messages);
  if (state.longTask && !rt.opts.continue) session.messages.push({ role: "system", content: rt.lang === "en" ? LONG_TASK_DIRECTIVE_EN : LONG_TASK_DIRECTIVE });
  await rt.injectSessionStart();
  const persist = () =>
    state.store.saveState({
      cwd: workspaceRoot,
      model: session.model,
      title: state.sessionTitle,
      taskTitle: state.taskTitle,
      messages: session.messages,
      backgroundWait: backgroundRuntime.waiting,
      usage: { ...session.usage },
    });
  let uiEvents: TurnEvents = plainEvents(() => {});
  const scheduler = new SessionScheduler({ runtime: backgroundRuntime, session, save: persist,
    notice: (text) => uiEvents.notice(text),
    user: async (text) => {
      // 图片(ContentPart[]):提取文字部分给 hook/store,图片部分随 session.addUser 一起发。
      const textStr = typeof text === "string" ? text : text.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");
      const up = await rt.gateUserPrompt(textStr);
      if (up.blocked) { uiEvents.notice(`[提交被 hook 阻止] ${up.reason || ""}`); return false; }
      state.store.append({ t: "user", text: textStr });
      await skillOps.refresh();
      session.addUser(text);
      state.taskTitle ??= firstUserExcerpt([{ role: "user", content: textStr }]);
      skillOps.nextRound();
      if (up.additionalContext) session.messages.push({ role: "system", content: `[hook 注入的上下文]\n${up.additionalContext}` });
      return true;
    },
    run: async (signal, onBoundary) => {
      const outcome = await rt.runMainTurn({
        write: () => {},
        events: logEvents(uiEvents, state.store), // 渲染的同时写日志
        signal,
        onBoundary,
        onCheckpoint: persist, // 每个工具轮落一次盘
      });
      if (outcome.kind !== "completed") return outcome;
      state.store.append({ t: "turn_end" });
      persist(); // 回合末存档(崩溃可恢复)
      return outcome;
    },
  });
  state.scheduler = scheduler;
  scheduler.recover();
  const slash = createSlashCommands({ ...rt, scheduler, persist });
  const contextTokens = rt.contextTokens;
  await runInkApp({
    welcome,
    skipBanner: firstRun,
    verbose: rt.opts.verbose,
    notify, // 审批/提问弹窗时桌面通知,用户切走也能知道 dao 在等确认
    getTabName: () => state.sessionTitle || state.taskTitle,
    scheduler,
    bindEvents: (events) => { uiEvents = events; },
    submit: async (text) => { scheduler.submit(text); await scheduler.settled(); },
    commands: slash.list(),
    runCommand: (line) => slash.dispatch(line),
    compact: async () => { const { before, after } = await rt.compactSession("manual"); return { before, after }; },
    getStatus: () => ({
      model: session.model,
      accountName: state.keySource.startsWith("profile:") ? state.profilesCfg.activeProfile : state.keySource ? "CLI" : undefined,
      permMode: rt.getMode(),
      promptTokens: session.usage.promptTokens,
      completionTokens: session.usage.completionTokens,
      cacheHitRatio: session.cacheHitRatio(),
      yolo: state.yolo,
      longTask: state.longTask,
      branch: readGitHead(workspaceRoot).branch, // 每次重读 .git/HEAD,切分支后立即刷新
      contextPct: (contextTokens() / state.contextWindow) * 100,
      contextWindow: state.contextWindow,
      contextUsed: contextTokens(),
      version: VERSION,
      sessionId: state.store.id,
    }),
    cycleMode: () => { state.yolo = !state.yolo; return rt.getMode(); }, // Shift+Tab:默认 ↔ 免审批
    register: rt.registerInk,
    completeFiles: (prefix) => (prefix ? fileCache.filter((f) => f.includes(prefix)) : fileCache).slice(0, 8),
    listResume: () =>
      listSessions(rt.sessionsDir).map((m) => ({
        id: m.id,
        label: `${m.id}${m.title ?? m.summary ? ` — ${m.title ?? m.summary}` : ""}${m.done ? "" : " ·未完成"}`,
      })),
    initialItems: resumed.items,
    listAgentTasks: () => rt.taskManager.all().filter((task) => task.kind === "agent"),
    subscribeTasks: (cb) => backgroundRuntime.subscribe(cb),
    runningTasks: () => backgroundRuntime.running().filter((s) => s.kind === "agent").length,
    runningShells: () => rt.processManager.runningCount(),
    convertForegroundToBackground: () => rt.ctx.foregroundRegistry!.convertAll(),
    listAccounts: accounts.list,
    switchAccount: accounts.switchTo,
    removeAccount: accounts.remove,
    addAccount: accounts.add,
    fetchGatewayModels: (baseUrl, key) => fetchModelIds({ provider: "deepseek", baseUrl, key }),
    listAccountModels: accounts.listAccountModels,
    listSkills: skillOps.list,
    setSkillEnabled: skillOps.setEnabled,
    batchSkills: skillOps.batch,
    listInvocableSkills: skillOps.invocable,
    listModels: accounts.listModels,
  });
  scheduler.close();
  rt.taskManager.cancelAll(); // 退出时中止所有后台任务
  await runHooks(rt.hooks, "SessionEnd", { cwd: workspaceRoot });
  await rt.mcp.close();
  rt.lspManager.disposeAll();
  state.store.markDone(); // 干净退出 → 标记会话完成(不再被 findResumable 当崩溃会话)
  if (session.usage.promptTokens > 0) write(`\n${session.usageSummary()}\n`);
  if (state.exitSessionId) write(`会话 ${state.exitSessionId} · 续写:dao -c ${state.exitSessionId}(或省略 id 续写最近一个)或启动后 /resume ${state.exitSessionId}\n`);
}
