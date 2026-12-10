import React, { useEffect, useRef, useState } from "react";
import { Box, Text, Static, useApp, useInput, usePaste, useStdout } from "ink";
import { commandNeedsPause } from "../../commands/scheduling.js";
import { t, setLang, getLang, switchLang, type Lang } from "../../i18n/i18n.js";
import type { ContentPart } from "../../client/types.js";
import { supportsVision } from "../../config/profiles.js";
import { semHex } from "../theme.js";
import { Welcome } from "../Welcome.js";
import { daoVerb, DAO_VERBS } from "../spinner_words.js";
import { formatTabTitle } from "../tab_attention.js";
import { AgentTasksPanel } from "./AgentTasksPanel.js";
import { usePicker, PickerList } from "./picker.js";
import { tail } from "./format.js";
import { Row, lastExpandableFull } from "./Row.js";
import { StatusBar } from "./StatusBar.js";
import { InputBox } from "./InputBox.js";
import { makeTurnEvents } from "./turn_events.js";
import { useInputField } from "./editor.js";
import { findImagePaths, loadImageParts } from "./images.js";
import { useApproval, ApprovalModal } from "./ApprovalModal.js";
import { useChoice, ChoiceModal } from "./ChoiceModal.js";
import { useAccountFlow, KeyPromptModal } from "./AccountFlow.js";
import { useCommandPickers } from "./command_pickers.js";
import type { AppDeps, LiveState, Paint, StatusInfo, TranscriptItem } from "./types.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// 权限模式的友好名(Shift+Tab 提示与状态栏共用),避免直接暴露内部枚举名。走 t() 跟随 locale。
const MODE_KEYS = new Set(["default", "bypassPermissions"]);
const modeLabel = (m: string): string => (MODE_KEYS.has(m) ? t("mode." + m) : m);
const MAX_LIVE_LINES = 12; // 流式动态区尾部行数的【上限】;实际取 liveCap(按屏高自适应)。完成后整段进 <Static>,故不丢内容。

const ACCOUNT_ADD = /^\s*\/accounts?\s+add(?:\s|$)/;
// 只有"/"后紧跟不含空格/斜杠的一个词才算命令,避免把 /Users/xxx/a.png 这类路径当命令。
const SLASH_COMMAND = /^\/[^\s/]+(\s|$)/;

export function App(deps: AppDeps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  // 输入、命令、恢复会话与流式事件都会刷新界面;标题未变时 setTitle 不写终端。
  useEffect(() => {
    deps.tabAttention?.setTitle?.(formatTabTitle(deps.welcome.info.cwd, deps.getTabName?.()));
  });
  const [bg, setBg] = useState(deps.welcome.bg); // /theme 运行时可切浅/深
  const c: Paint = (sem) => semHex(sem, bg);
  // /clear /rewind /resume 重置 transcript 时递增,强制 <Static> 重挂载:
  // Ink 的 <Static> 内部维护 index(只渲染 items.slice(index)),重置 items 为短数组后
  // index 仍指向旧位置 → 新 welcome 不渲染;且 fullStaticOutput(已写入终端的累积
  // static 文本)不会被清,每帧仍把旧内容写到屏幕。换 key 触发 unmount→remount,
  // Ink 的 handleStaticChange 会清空 fullStaticOutput,新 <Static> 的 index 从 0
  // 开始能正常渲染 welcome。配合写清屏转义序列擦掉终端上已输出的物理字符。
  const [staticKey, setStaticKey] = useState(0);

  const initial = deps.initialItems ?? [];
  const idRef = useRef(initial.reduce((m, it) => Math.max(m, it.id), 0) + 1);
  const nextId = () => idRef.current++;
  // token 数格式化:<1k 显示原数,1k+ 显示 k 单位(与 StatusBar 的 fmt 风格一致)。
  const fmtTok = (n: number) => (n < 1000 ? String(n) : (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k");
  // 欢迎屏延迟固化:会话开始前留在动态区(随终端 resize 重排),
  // 首个 transcript 项产生时才作为 items[0] 进 <Static>(恢复会话则直接固化)。
  const [items, setItems] = useState<({ id: number; kind: "welcome" } | TranscriptItem)[]>(
    initial.length ? [{ id: 0, kind: "welcome" }, ...initial] : [],
  );
  const welcomeCommitted = useRef(initial.length > 0);
  const [live, setLive] = useState<LiveState | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusInfo>(deps.getStatus());
  const [tick, setTick] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [ask, setAsk] = useState<{ question: string; resolve: (s: string) => void; account?: boolean } | null>(null);
  const [askInput, setAskInput] = useState("");
  // Shift+Tab 切权限模式后,在输入框下方短暂提示(不进 transcript scrollback);约 2.5s 后淡出。
  const [modeHint, setModeHint] = useState<string | null>(null);
  const modeHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ctrl+C 退出需连按两次(防误触):首次按下只提示+计时,2s 内再按一次才真退出;超时则回到未武装态。
  const [exitArmed, setExitArmed] = useState(false);
  const exitArmedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (exitArmedTimer.current) clearTimeout(exitArmedTimer.current); }, []);
  // account/skill/model/provider/网关模型/resume 共用的模态选择器(同一时刻只开一个,按键优先于审批与提问)。
  const picker = usePicker<unknown>();
  // Ctrl+G 唤出的对话导航面板:列出所有用户消息(摘要),↑↓ 选择、Enter 跳转(回看那轮对话)、Esc 关闭。
  // 独立于模态选择器的实例:按键优先级排在审批/提问/中断之后(运行中也能开)。
  const jump = usePicker<TranscriptItem>();
  // 回看模式:Enter 跳转后激活,在动态区渲染选中的那轮历史对话(只读);Esc 退出回到当前 transcript。
  // 不把历史条目 push 进 items(那会污染 scrollback 且无法撤销),而是临时切到只读视图。
  const [reviewMode, setReviewMode] = useState<TranscriptItem[] | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const lastSubmitRef = useRef(""); // 最近一次用户提交的文本;ESC 中断后回填输入框,避免重打
  const wordBaseRef = useRef(0); // 本回合 spinner 道家动词的随机起点(daoVerb 据此 + tick 轮换)
  const reasoningRef = useRef(""); // 本次模型响应累积的思考(同步提交,保证"思考在前、答案在后")
  // 会话内 /loop:定时把 prompt 排进 queued(空闲时自动跑);退出时清理。
  const loopRef = useRef<{ prompt: string; timer: ReturnType<typeof setInterval> } | null>(null);
  useEffect(() => () => { if (loopRef.current) clearInterval(loopRef.current.timer); }, []);
  const busyRef = useRef(false);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  const [taskTick, setTaskTick] = useState(0); // 后台任务状态变化计数(驱动通知处理/计数刷新)
  const [agentTasksOpen, setAgentTasksOpen] = useState(false);
  const [schedulerStatus, setSchedulerStatus] = useState(deps.scheduler?.status());
  const [bgRunning, setBgRunning] = useState(0);
  const [bgShells, setBgShells] = useState(0);
  const [queued, setQueued] = useState<string[]>([]); // 运行中排队的用户输入(steering)
  const [pendingCmds, setPendingCmds] = useState<string[]>([]); // 运行中输入、需等回合结束再执行的斜杠命令
  const [expanded, setExpanded] = useState(!!deps.verbose); // ctrl+o 展开全量(--verbose 启动时默认开)

  // 首次 pushItem 时分两步:先单独提交 welcome 进 <Static>,再在下一帧提交真正的 item。
  // 一次性合并 [welcome, user] 会在低终端(欢迎屏溢出)下触发 shouldClearTerminal 路径,
  // 该路径与 spinner setTick 的微任务竞态会导致 user 行渲染为空(偶发"首次输入不反显")。
  // 拆成两次 setItems 后:第一次只把 welcome 从动态区固化进 <Static>(index 0→1),
  // 第二次才追加 user(index 1→2),每次只新增一个 item,<Static> 的增量渲染不会命中
  // shouldClearTerminal,消除竞态。
  const welcomeSplitDone = useRef(welcomeCommitted.current);
  const pushItem = (it: TranscriptItem) => {
    if (welcomeCommitted.current || welcomeSplitDone.current) {
      setItems((p) => [...p, it]);
      return;
    }
    // 首次:先固化 welcome,下一帧再追加 item——两步走,不合并。
    welcomeSplitDone.current = true;
    welcomeCommitted.current = true;
    setItems([{ id: 0, kind: "welcome" } as const]);
    queueMicrotask(() => {
      if (process.env.DAO_DEBUG_TUI) process.stderr.write(`[tui] pushItem: welcome committed, queuing ${it.kind}\n`);
      setItems((p) => [...p, it]);
    });
  };
  const notice = (text: string) => pushItem({ id: nextId(), kind: "notice", text });
  const refreshStatus = () => setStatus(deps.getStatus());
  // 模态中 ESC:把回合让给用户(先 resolve 悬空的工具调用,再打断)。
  const interrupt = () => { controllerRef.current?.abort(); deps.scheduler?.pause(); };
  const editor = useInputField(deps);
  const { field, setField, expandPastes, pastePreview } = editor;
  const input = field.text;
  const approval = useApproval(deps, interrupt);
  const choice = useChoice({ onAnswer: (val) => pushItem({ id: nextId(), kind: "user", text: val }), onInterrupt: interrupt });
  const askLine = (question: string) => new Promise<string>((resolve) => setAsk({ question, resolve, account: true }));
  const account = useAccountFlow({ deps, picker, askLine, notice, refreshStatus });
  const { openSkillPicker, openModelPicker } = useCommandPickers(picker, deps, notice, refreshStatus);
  const makeEvents = () => makeTurnEvents({ reasoningRef, setLive, pushItem, nextId, refreshStatus, pastePreview, setQueued });

  // spinner / elapsed 计时(仅 busy 时)。
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((x) => x + 1), 90);
    return () => clearInterval(t);
  }, [busy]);

  // 注册审批 / 提问模态,供 index 的 gate 与 ctx.ask 委派。
  useEffect(() => {
    const askUser = (question: string) =>
      new Promise<string>((resolve) => {
        setAsk({ question, resolve });
        deps.tabAttention?.mark();
        deps.notify?.("dao", `待回答:${question.slice(0, 60)}`);
      });
    const askChoice: typeof choice.open = (question, options, multi, meta) => {
      const answer = choice.open(question, options, multi, meta);
      deps.tabAttention?.mark();
      deps.notify?.("dao", `待选择:${question.slice(0, 60)}`);
      return answer;
    };
    deps.register({ approvalPrompt: approval.request, askUser, askChoice });
  }, [deps]);

  // deferred:回合结束后补执行的排队命令,不清空用户此刻正在打的草稿。
  async function onSubmit(raw: string, deferred = false) {
    const text = raw.trim(); // 展示用(可能含 [粘贴#N] 占位)
    const full = expandPastes(text); // 喂模型/命令用(占位展开:文本 → string,图片 → ContentPart[])
    if (!deferred) setField({ text: "", cursor: 0 });
    if (!text) return;
    const addingAccount = typeof full === "string" && ACCOUNT_ADD.test(full);
    if (!addingAccount) lastSubmitRef.current = text;
    editor.record(text, addingAccount);
    // 命令路径只用文本;图片内容不走命令(不可能用图片 /clear)。
    // 只有"/"后紧跟不含空格/斜杠的一个词(到空白或结尾为止)才算像命令——单纯 text.startsWith("/")
    // 会把粘贴/拖进来的绝对路径(如 /Users/xxx/Desktop/a.jpeg,同样以 "/" 开头)也当命令处理,
    // 送进 dispatchCommand 找不到匹配,报一句不知所云的"未知命令:/Users/..."。路径这类不像命令的
    // 内容直接落到下面当普通文本发送,让模型看到原文自己判断,而不是被命令分发拦在半路报错。
    const looksLikeSlashCommand = SLASH_COMMAND.test(text);
    if (typeof full === "string" && (looksLikeSlashCommand || addingAccount)) {
      // Only commands that may mutate execution/history need to stop the turn.
      if (commandNeedsPause(full, deps.commands)) {
        deps.scheduler?.pause();
        await deps.scheduler?.settled();
      }
      const [name, ...commandArgs] = full.trim().slice(1).split(/\s+/);
      if (name === "theme") {
        const next = bg === "dark" ? "light" : "dark";
        setBg(next);
        // 仅本会话临时覆盖;不落盘——下次启动仍按终端背景自动探测(纯自动适配)。
        notice(t("ui.notice.themeSwitched", next === "light" ? t("ui.theme.light") : t("ui.theme.dark")));
        return;
      }
      // /lang [zh|en]:无参切换,带参校验;立即生效(整个 TUI 文案走 t(),后续渲染即换语言)+持久化。
      if (name === "lang") {
        const arg0 = text.split(/\s+/)[1]?.toLowerCase();
        const raw = arg0 === "zh" || arg0 === "en" ? arg0 : arg0 ? "" : (getLang() === "zh" ? "en" : "zh");
        if (raw !== "zh" && raw !== "en") {
          notice(t("ui.notice.langInvalid", text.split(/\s+/)[1] ?? ""));
          return;
        }
        const next: Lang = raw;
        setLang(next);
        void switchLang(next);
        // 切换后的确认提示用【新语言】渲染,本身就是生效演示。
        notice(next === "zh" ? "已切换语言:中文(/lang 再切回;已保存,重启后仍生效)" : "Language switched: English (/lang to toggle back; saved, persists after restart)");
        return;
      }
      if (name === "loop") {
        const parts = full.trim().split(/\s+/);
        const arg = parts[1];
        if (!arg || arg === "off") {
          if (loopRef.current) { clearInterval(loopRef.current.timer); loopRef.current = null; notice(t("ui.loop.stopped")); }
          else notice(t("ui.loop.usageFull"));
          return;
        }
        const m = /^(\d+)(s|m|h)$/.exec(arg);
        const loopPrompt = parts.slice(2).join(" ").trim();
        if (!m || !loopPrompt) { notice(t("ui.loop.usage")); return; }
        const ms = Number(m[1]) * (m[2] === "h" ? 3600000 : m[2] === "m" ? 60000 : 1000);
        if (loopRef.current) clearInterval(loopRef.current.timer);
        // 到点把 prompt 排队(去重:同一 prompt 未消费完不重复排),空闲时自动跑。
        const timer = setInterval(() => {
          if (deps.scheduler) {
            if (!deps.scheduler.hasQueued(loopPrompt)) {
              deps.scheduler.submit(loopPrompt);
              pushItem({ id: nextId(), kind: "user", text: pastePreview(loopPrompt) });
            }
          } else setQueued((q) => (q.includes(loopPrompt) ? q : [...q, loopPrompt]));
        }, ms);
        loopRef.current = { prompt: loopPrompt, timer };
        notice(t("ui.loop.started", arg, loopPrompt.slice(0, 40)));
        return;
      }
      // /resume 无参:弹出可上下选择的会话列表(选中即载入,无需再输命令);带 id 时直接载入。两路都经 loadResume(会重放末段对话)。
      if (name === "resume") {
        const rid = text.split(/\s+/)[1];
        if (!rid) {
          const list = deps.listResume?.() ?? [];
          if (!list.length) { notice(t("ui.resume.none")); return; }
          void picker.open(list.map((it) => ({ label: it.label, value: it.id })), { title: t("ui.resume.title", list.length) })
            .then((id) => { if (id) void loadResume(id); else notice(t("ui.resume.cancelled")); });
          return;
        }
        loadResume(rid);
        return;
      }
      if (name === "account" || name === "accounts") {
        if (!commandArgs.length) { void account.openAccountPicker(); return; }
        if (addingAccount && commandArgs.length === 1) { void account.runAddAccount(); return; }
      }
      // /skills 无参 → 弹技能选择器(逐个开关 + 批量);带参(off/on/bundled…)落到 runCommand 文本路径。
      if (name === "skills" && !text.trim().split(/\s+/)[1] && deps.listSkills) { openSkillPicker(); return; }
      if (name === "model" && !commandArgs.length && (deps.listAccountModels || deps.listModels)) { void openModelPicker(); return; }
      let res: Awaited<ReturnType<typeof deps.runCommand>>;
      try {res=await deps.runCommand(full);}catch(error){notice(String(error));return;}
      if (res.exit) { exit(); return; }
      if (res.compact) {
        const compactingId = nextId();
        pushItem({ id: compactingId, kind: "notice", text: t("ui.notice.compacting") });
        try {
          const { before, after } = await deps.compact();
          // 替换"正在压缩"为最终结果(而非追加一条,避免两条 notice 并存)。
          setItems((prev) => prev.map((it) =>
            it.id === compactingId
              ? { ...it, text: after < before
                  ? t("ui.notice.compactResult", fmtTok(before), fmtTok(after), Math.round((1 - after / before) * 100))
                  : t("ui.notice.compactSkipped") }
              : it,
          ));
        } catch (e) {
          setItems((prev) => prev.map((it) =>
            it.id === compactingId ? { ...it, text: t("ui.notice.error", (e as Error).message) } : it,
          ));
        }
        setStatus(deps.getStatus());
        return;
      }
      if (name === "clear" || res.clearTranscript) {
        // /clear /rewind /resume:重置可视 transcript。
        // 递增 staticKey 强制 <Static> 重挂载(清 fullStaticOutput + 重置内部 index),
        // 并写清屏转义序列擦掉终端上已输出的物理字符,否则旧内容残留在屏幕上。
        setItems(welcomeCommitted.current ? [{ id: 0, kind: "welcome" }] : []);
        setStaticKey((k) => k + 1);
        stdout?.write("\x1b[2J\x1b[3J\x1b[H");
      }
      if (res.output) notice(res.output);
      // 自定义命令:展开成 prompt → 当作一个回合跑。
      if (res.prompt) {
        pushItem({ id: nextId(), kind: "user", text: pastePreview(text) });
        await runAgentTurn(res.prompt);
        return;
      }
      setStatus(deps.getStatus());
      return;
    }
    pushItem({ id: nextId(), kind: "user", text: pastePreview(text) });
    // @图片路径检测:输入文本中 @path/to/image.png → 读文件转 base64 → ContentPart[]
    if (typeof full === "string") {
      const imagePaths = findImagePaths(full);
      if (imagePaths.length > 0) {
        const currentModel = deps.getStatus().model;
        if (!supportsVision(currentModel)) {
          notice(`⚠ 当前模型 ${currentModel} 不支持图片输入,图片已忽略。可用 /model 换支持图片的模型。`);
          await runAgentTurn(full);
          return;
        }
        const { parts, loaded } = await loadImageParts(full, imagePaths, process.cwd(), notice);
        if (loaded > 0) { await runAgentTurn(parts); return; }
      }
    }
    // 图片粘贴内容:检查当前模型是否支持图片;不支持则只发文字部分并提示用户。
    if (Array.isArray(full)) {
      const currentModel = deps.getStatus().model;
      if (!supportsVision(currentModel)) {
        const textOnly = full.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(" ").trim();
        notice(`⚠ 当前模型 ${currentModel} 不支持图片输入,图片已忽略。可用 /model 换支持图片的模型。`);
        await runAgentTurn(textOnly || "[图片已忽略]");
        return;
      }
    }
    await runAgentTurn(full);
  }

  // 跑一个回合(用户输入 / 后台任务通知共用):管理 busy/live/中断/出错。
  async function runAgentTurn(text: string | ContentPart[]) {
    deps.tabAttention?.clear();
    if (deps.scheduler) { deps.scheduler.submit(text); await deps.scheduler.settled(); return; }
    setBusy(true);
    setStartedAt(Date.now());
    wordBaseRef.current = Math.floor(Math.random() * DAO_VERBS.length); // 每回合换一个道家动词起点
    reasoningRef.current = "";
    setLive({ reasoning: "", content: "", tools: [], toolCount: 0, lastActivity: "" });
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      await deps.submit(text, { events: makeEvents(), signal: controller.signal });
      deps.tabAttention?.mark(controller.signal.aborted ? "attention" : "completed");
    } catch (e) {
      deps.tabAttention?.mark();
      notice(t("ui.notice.error", (e as Error).message));
    } finally {
      setBusy(false);
      setLive(null);
      setStatus(deps.getStatus());
      controllerRef.current = null;
    }
  }

  // 无调度器时的兜底:回合刚收尾时漏在队列里的追加输入,开一个新回合补上。后台结果一律经调度器送达。
  const procRef = useRef(false);
  async function flushLeftoverSteering() {
    if (deps.scheduler || procRef.current || busyRef.current) return;
    // 正常情况下排队输入在上一个回合的下一个工具轮边界就被 onBoundary 消费掉了(见 runAgentTurn
    // 里 events.userMessage),这里是兜底:极窄的竞态窗口(模型刚给出最终答案、回合已经收尾,
    // 但用户在这之间敲了回车)会让输入漏在队列里没被那个已经结束的回合消费——直接从真实队列
    // (deps.drainSteering,不是本地镜像)取走,开一个新回合补上,避免漏发也避免和已消费的重复。
    if (queued.length > 0) {
      const leftover = deps.drainSteering?.() ?? [];
      if (leftover.length > 0) {
        procRef.current = true;
        try {
          setQueued([]);
          for (const m of leftover) pushItem({ id: nextId(), kind: "user", text: pastePreview(m) });
          await runAgentTurn(leftover.join("\n\n"));
        } finally {
          procRef.current = false;
        }
        return;
      }
      setQueued([]); // 真实队列已空(已被上一个回合正常消费完),本地镜像跟着清空
    }
  }

  // 订阅后台任务变化:bump taskTick(驱动下面的 effect)。
  useEffect(() => {
    return deps.subscribeTasks?.(() => setTaskTick((t) => t + 1));
  }, []);
  useEffect(() => {
    deps.bindEvents?.(makeEvents());
    let wasRunning = false;
    return deps.scheduler?.subscribe((status) => {
      setSchedulerStatus(status);
      const running = status.state === "running";
      busyRef.current = running;
      setBusy(running);
      if (running && !wasRunning) {
        deps.tabAttention?.clear();
        setStartedAt(Date.now());
        reasoningRef.current = "";
        setLive({ reasoning: "", content: "", tools: [], toolCount: 0, lastActivity: "" });
      } else if (!running) {
        setLive(null);
        setStatus(deps.getStatus());
        // 等后台任务时尚未完成;成功用绿点,暂停/异常用黄点。
        if (wasRunning && status.state === "idle") deps.tabAttention?.mark("completed");
        else if (wasRunning && status.state === "paused") deps.tabAttention?.mark();
      }
      wasRunning = running;
    });
  }, []);
  // 任务变化或回合结束时:刷新运行计数;空闲则补上漏掉的追加输入。
  useEffect(() => {
    setBgRunning(deps.runningTasks?.() ?? 0);
    setBgShells(deps.runningShells?.() ?? 0);
    if (!busy) void flushLeftoverSteering();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, taskTick, queued]);
  // 回合结束:依次执行运行中排队的斜杠命令(一次性取走,串行跑,避免并发改会话)。
  useEffect(() => {
    if (busy || pendingCmds.length === 0) return;
    const cmds = pendingCmds;
    setPendingCmds([]);
    void (async () => { for (const c of cmds) await onSubmit(c, true); })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, pendingCmds]);

  // 后台 shell 存在时定期轮询(进程退出不触发 taskTick,需主动刷新计数)。
  useEffect(() => {
    if (deps.scheduler || bgShells === 0) return;
    const t = setInterval(() => setBgShells(deps.runningShells?.() ?? 0), 2000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bgShells]);

  // 选中会话 → 委派 /resume <id>(载入逻辑在 index),并应用其结果(重置 transcript + 提示)。
  const loadResume = async (id: string) => {
    try {
    deps.scheduler?.pause(); await deps.scheduler?.settled();
    const res = await deps.runCommand("/resume " + id);
    if (res.clearTranscript) {
      setItems(welcomeCommitted.current ? [{ id: 0, kind: "welcome" }] : []);
      setStaticKey((k) => k + 1);
      stdout?.write("\x1b[2J\x1b[3J\x1b[H");
    }
    if (res.resumeItems?.length) for (const it of res.resumeItems) pushItem({ ...it, id: nextId() }); // 重放末段对话
    if (res.output) notice(res.output);
    setStatus(deps.getStatus());
    }catch(error){notice(String(error));}
  };

  // Ctrl+G 对话导航:列出所有用户消息(摘要),默认定位到最近一条;Enter 把那条到下一条用户消息(或末尾)
  // 之间的条目切到只读回看视图——不 push 进 items(那会污染 scrollback 且无法撤销),Esc 退出回到当前 transcript。
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const openJumpPicker = (userItems: TranscriptItem[]) => {
    const n = userItems.length;
    void jump.open(
      userItems.map((it, i) => ({ label: `${i + 1}. ${(it.kind === "user" ? it.text : "").replace(/\n/g, " ").trim().slice(0, 60) || "(空)"}`, value: it })),
      {
        title: `对话导航(共 ${n} 条用户消息)· ↑↓ 选择 · ⏎ 跳转 · Esc 关闭`,
        accent: "gold",
        initial: n - 1,
        digits: false,
        window: () => Math.max(5, (process.stdout.rows ?? 40) - 8),
        more: (dir, k) => (dir === "above" ? `  ↑ ${k} 条更早` : `  ↓ ${k} 条更晚`),
        onPick: ({ value: target }) => {
          const all = itemsRef.current;
          const users = all.filter((it): it is TranscriptItem => "kind" in it && it.kind === "user");
          const at = users.indexOf(target);
          if (at < 0) return false; // 打开期间 transcript 已重置:直接关闭,不跳转
          const nextUser = users[at + 1];
          const endAt = nextUser ? all.indexOf(nextUser) : all.length;
          setReviewMode(all.slice(all.indexOf(target), endAt).filter((it): it is TranscriptItem => "kind" in it));
          return false;
        },
      },
    );
  };

  useInput((ch, key) => {
    // Ink 会去掉焦点序列的 ESC 前缀。先消费,防止 [I/[O 混进输入或触发模态操作。
    if (ch === "[I") { deps.tabAttention?.clear(); return; }
    if (ch === "[O") return;
    deps.tabAttention?.clear(); // 不支持焦点事件的终端,首次按键也能清除。
    if (account.progress || account.keyPrompt) return;
    if (picker.handleKey(ch, key)) return;
    if (approval.state) { approval.handleKey(ch, key); return; }
    if (choice.state) { choice.handleKey(ch, key); return; }
    if (ask) {
      if (key.escape) {
        ask.resolve(ask.account ? "" : "[用户中断]"); setAsk(null); setAskInput("");
        if (!ask.account) { controllerRef.current?.abort(); deps.scheduler?.pause(); }
        return;
      }
      if (key.return) {
        pushItem({ id: nextId(), kind: "user", text: askInput || "(用户未回答)" });
        ask.resolve(askInput); setAsk(null); setAskInput("");
      }
      else if (key.backspace || key.delete) setAskInput((s) => s.slice(0, -1));
      else if (ch && !key.ctrl && !key.meta) setAskInput((s) => s + ch);
      return;
    }
    // 模型运行或等待期间也可只读查看任务。
    if (key.ctrl && ch === "t" && deps.listAgentTasks) {
      setAgentTasksOpen((open) => !open);
      return;
    }
    if (agentTasksOpen && !(key.ctrl && ch === "c")) {
      if (key.escape) setAgentTasksOpen(false);
      return;
    }
    if (key.escape && (busy || schedulerStatus?.state === "waiting")) {
      // 有还没被消费的排队输入:先只取消这些排队输入,不打断正在跑的回合——第二次 ESC 才真正中断。
      // 取消的内容不回填输入框(和下面"中断当前回合"的回填语义不一样,避免和用户当前草稿混在一起)。
      if ((deps.scheduler?.cancelQueued() ?? 0) > 0 || queued.length > 0 || pendingCmds.length > 0) {
        deps.drainSteering?.();
        setQueued([]);
        setPendingCmds([]);
        notice(t("ui.notice.steeringCancelled"));
        return;
      }
      controllerRef.current?.abort(); deps.scheduler?.pause();
      // 回填:输入框为空时,把刚中断的那条提交放回去,方便改了再发(不覆盖已打的新草稿)。
      if (!input.trim() && lastSubmitRef.current) {
        editor.refill(lastSubmitRef.current);
      }
      return;
    }
    if (key.ctrl && ch === "c") {
      if (exitArmed) { exit(); return; }
      setExitArmed(true);
      if (exitArmedTimer.current) clearTimeout(exitArmedTimer.current);
      exitArmedTimer.current = setTimeout(() => setExitArmed(false), 2000);
      return;
    }
    // Shift+Tab:权限模式在 默认 ↔ 免审批 间切换,随时可用。
    if (key.tab && key.shift && deps.cycleMode) {
      const m = deps.cycleMode();
      setStatus(deps.getStatus());
      // 在输入框下方短暂提示(不进 scrollback);2.5s 后淡出。
      setModeHint(modeLabel(m));
      if (modeHintTimer.current) clearTimeout(modeHintTimer.current);
      modeHintTimer.current = setTimeout(() => setModeHint(null), 2500);
      return;
    }
    // Ctrl+O:展开/折叠全量输出(参考)。已打印进 scrollback 的无法原地改,
    // 故开启时把"最近一条可展开项"的完整内容追加显示,后续输出按展开态渲染。
    if (key.ctrl && ch === "o") {
      const next = !expanded;
      if (next) {
        const full = lastExpandableFull(items);
        if (full) notice(full);
      }
      setExpanded(next);
      notice(next ? t("ui.notice.expandAll") : t("ui.notice.collapseAll"));
      return;
    }
    // Ctrl+B:把当前正在前台跑的调用(Bash/Agent)转成后台,主循环立刻恢复响应。
    // 跟 ESC 一样只在有回合在跑(busy)时才有意义;没有前台调用时 convertForegroundToBackground
    // 返回 0,静默不提示——不是"这个键没反应",是"确实没有能转的东西"。
    if (key.ctrl && ch === "b" && busy && deps.convertForegroundToBackground) {
      const n = deps.convertForegroundToBackground();
      if (n > 0) notice(t("ui.notice.convertedToBackground", n));
      return;
    }
    // Ctrl+G:唤出/关闭对话导航面板。随时可用(busy 也能回看历史)。
    // 不用 Ctrl+J(虽 J for Jump 更直觉):Ink 的 parseKeypress 把 \x0a(LF)当 enter 而非 ctrl+j,
    // 真实终端里 Ctrl+J 发的就是 \x0a,会被当回车——无法区分。Ctrl+G 的 \x07 能正确解析为 ctrl+g。
    if (key.ctrl && ch === "g") {
      const userItems = items.filter((it): it is TranscriptItem => "kind" in it && it.kind === "user");
      if (userItems.length === 0) return; // 没有用户消息,不弹面板
      if (jump.state) jump.close();
      else openJumpPicker(userItems);
      return;
    }
    // 回看模式:Esc 退出回到当前 transcript;其他键一律吞掉(只读视图,不响应输入)。
    if (reviewMode) {
      if (key.escape) setReviewMode(null);
      return;
    }
    // 对话导航面板:↑↓ 浏览、Enter 跳转(回看那轮对话)、Esc 关闭。
    if (jump.handleKey(ch, key)) return;
    if (busy) {
      // 运行中:支持排队输入(steering)。回车排队,下一个工具轮边界(不用等整个回合跑完)就会被注入。
      if (key.return) {
        const v = field.text.trim();
        if (v) {
          const ev = expandPastes(v);
          if (typeof ev === "string" && ACCOUNT_ADD.test(ev)) { void onSubmit(v); return; }
          // 斜杠命令不当普通文本塞进回合:只读/开关类立即执行;会打断回合的(pauses)和无调度器时,等回合结束再执行。
          if (SLASH_COMMAND.test(v)) {
            if (deps.scheduler && !commandNeedsPause(typeof ev === "string" ? ev : v, deps.commands)) { void onSubmit(v); return; }
            setPendingCmds((q) => [...q, v]);
            notice(t("ui.notice.commandDeferred", v.slice(0, 50)));
            setField({ text: "", cursor: 0 });
            return;
          }
          if (deps.scheduler) {
            deps.scheduler.submit(ev);
            pushItem({ id: nextId(), kind: "user", text: pastePreview(v) });
            notice(t("ui.notice.inputAdded"));
          } else {
            const s = typeof ev === "string" ? ev : JSON.stringify(ev);
            setQueued((q) => [...q, s]);
            deps.queueSteering?.(s);
            notice(t("ui.notice.queued", v.slice(0, 50)));
          }
        }
        setField({ text: "", cursor: 0 });
        return;
      }
      if (key.backspace || key.delete) { editor.backspace(); return; }
      if (ch && !key.ctrl && !key.meta) editor.insert(ch);
      return;
    }
    if (key.return) { void onSubmit(input); return; }
    if (key.ctrl && ch === "d") { if (field.text === "") { exit(); } return; } // 空行 Ctrl-D 退出
    editor.handleKey(ch, key);
  });

  // 粘贴:bracketed paste 下整段作一个字符串进来(不经 useInput),原样追加进输入框、不自动提交。
  usePaste((text) => {
    deps.tabAttention?.clear();
    if (approval.state || account.keyPrompt || account.progress || picker.state) return;
    if (choice.state) { choice.handlePaste(text); return; }
    if (ask) { setAskInput((s) => s + text); return; }
    if (agentTasksOpen) return;
    editor.paste(text);
  });

  const elapsed = busy ? ((Date.now() - startedAt) / 1000).toFixed(1) : "0.0";
  const spin = SPINNER[tick % SPINNER.length] ?? "⠋";
  // 思考/做事 spinner 词:本回合随机起点 + 随时间缓慢轮换(约 1.8s 换一个)。
  const verb = daoVerb(wordBaseRef.current + Math.floor(tick / 20));
  // 流式预览高度【自适应屏高】:给状态行/输入框/边距留 ~10 行,杜绝动态区超过屏高 →
  // 否则 ink 每个 token 重绘时会把超出部分滚动、连带重画 <Static>(欢迎屏太极闪现)+ 整屏闪。
  // 完整思考/答案在回合结束都会进 <Static>,预览短一点不丢内容。每个 token 都会重渲染,故 resize 也能跟上。
  const liveCap = Math.max(4, Math.min(MAX_LIVE_LINES, (process.stdout.rows ?? 40) - 10));
  // 动态区可用列宽:tail() 按此把逻辑长行折成视觉行来限高(见 tail 注释)。
  const liveCols = process.stdout.columns ?? 80;

  // 调试日志:DAO_DEBUG_TUI=1 时记录 <Static> 渲染入参,便于排查"首次输入不反显"等渲染竞态。
  const debugItemsRef = useRef<number>(-1);
  if (process.env.DAO_DEBUG_TUI) {
    if (debugItemsRef.current !== items.length) {
      debugItemsRef.current = items.length;
      const kinds = items.map((it) => it.kind).join(",");
      process.stderr.write(`[tui] Static render: items.length=${items.length} kinds=[${kinds}] busy=${busy} live=${!!live}\n`);
    }
  }
  return (
    <Box flexDirection="column">
      {/* 会话开始前:欢迎屏在动态区,随终端 resize 实时重排(useTermWidth 订阅)。 */}
      {items.length === 0 && !deps.skipBanner && !agentTasksOpen ? (
        <Welcome info={deps.welcome.info} caps={deps.welcome.caps} bg={bg} maxim={deps.welcome.maxim} />
      ) : null}
      <Static key={staticKey} items={items}>
        {(item, index) =>
          item.kind === "welcome" ? (
            deps.skipBanner ? null : <Welcome key={item.id} info={deps.welcome.info} caps={deps.welcome.caps} bg={bg} maxim={deps.welcome.maxim} />
          ) : (
            <Row key={item.id} item={item} c={c} expanded={expanded} />
          )
        }
      </Static>

      {agentTasksOpen && deps.listAgentTasks && !approval.state && !ask && !choice.state && !picker.state && (
        <AgentTasksPanel listTasks={deps.listAgentTasks} />
      )}

      {reviewMode && !agentTasksOpen && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("gold")} paddingX={1}>
          <Text color={c("gold")}>↻ 回看历史对话(共 {reviewMode.length} 条记录)· Esc 返回当前对话</Text>
          {reviewMode.map((it) => (
            <Row key={it.id} item={it} c={c} />
          ))}
          <Text color={c("dim")}>— 回看结束,按 Esc 返回 —</Text>
        </Box>
      )}

      {live && !agentTasksOpen && (
        <Box flexDirection="column" marginTop={1}>
          {/* 推理预览:只显示思考文本(spinner/动词/耗时统一放下方状态行,避免重复)。 */}
          {live.reasoning && !live.content ? (
            <Text color={c("dim")}>{tail(live.reasoning, liveCap, liveCols)}</Text>
          ) : null}
          {live.content ? <Text>{tail(live.content, liveCap, liveCols)}</Text> : null}
          {/* 唯一的状态行:spinner + 当前活动/动词 + 耗时 + 工具数 + 排队数(长任务也看得见在干嘛)。 */}
          <Text color={c("dim")}>
            {spin} {live.lastActivity || (live.content ? t("ui.live.generating") : verb)}…{" "}
            ({elapsed}s{live.toolCount > 0 ? ` · ${t("ui.live.toolCount", live.toolCount)}` : ""}{queued.length + pendingCmds.length ? ` · ${t("ui.live.queued", queued.length + pendingCmds.length)}` : ""} · {t("ui.live.interrupt")})
          </Text>
        </Box>
      )}

      <ApprovalModal ctl={approval} c={c} />

      {picker.state && <PickerList state={picker.state} bg={bg} />}

      {jump.state && <PickerList state={jump.state} bg={bg} />}

      <ChoiceModal ctl={choice} c={c} />

      <KeyPromptModal ctl={account} bg={bg} c={c} />
      {ask && !account.keyPrompt && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
          <Text color={c("jade")}>{ask.question}</Text>
          <Text color={c("ink")}>› {askInput}<Text color={c("jade")}>▎</Text></Text>
        </Box>
      )}

      {account.progress && <Text color={c("dim")}>{t(`ui.account.${account.progress}`)}</Text>}
      {!agentTasksOpen && !approval.state && !ask && !choice.state && !picker.state && !account.keyPrompt && !account.progress && (
        <InputBox input={input} cursor={field.cursor} busy={busy} exitArmed={exitArmed} tick={tick} deps={deps} c={c} />
      )}

      {modeHint && !approval.state && !ask && !choice.state && !picker.state ? (
        <Text color={c("jade")}>{"  "}{t("ui.modeHint")} {modeHint}</Text>
      ) : null}
      {schedulerStatus?.state === "waiting" ? <Text color={c("gold")}>{t("ui.waitingTasks", schedulerStatus.waiting?.count ?? 0)}</Text> : null}
      {schedulerStatus?.state === "recovering" ? <Text color={c("gold")}>{t("ui.backgroundRecovering")}</Text> : null}
      {schedulerStatus?.state === "paused" && (schedulerStatus.runningTasks > 0 || bgRunning > 0 || bgShells > 0) ? (
        <Text color={c("gold")}>{t("ui.backgroundStillRunning")}</Text>
      ) : null}
      {bgRunning > 0 ? <Text color={c("gold")}>{t("ui.bgRunning", bgRunning)}{deps.listAgentTasks ? " · Ctrl+T" : ""}</Text> : null}
      <StatusBar status={status} c={c} bgShells={bgShells} />
    </Box>
  );
}
