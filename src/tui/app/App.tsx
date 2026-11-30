import React, { useEffect, useRef, useState } from "react";
import { AgentTasksPanel } from "./AgentTasksPanel.js";
import { commandNeedsPause } from "../../commands/scheduling.js";
import { Box, Text, Static, useApp, useInput, usePaste, useStdout } from "ink";
import { highlight } from "cli-highlight";
import { promises as fs } from "node:fs";
import path from "node:path";
import { renderMarkdown } from "../markdown.js";
import { semHex } from "../theme.js";
import { Welcome } from "../Welcome.js";
import { t, tips, setLang, getLang, switchLang, type Lang } from "../../i18n/i18n.js";
import { daoVerb, DAO_VERBS } from "../spinner_words.js";
import { clampLines, parseTodoResult } from "./format.js";
import { displayWidth, truncateWidth } from "../width.js";
import type { TurnEvents } from "../render.js";
import type { ApprovalDecision, ApprovalPrompt, ApprovalRequest } from "../../approval/types.js";
import type { AppDeps, LiveState, StatusInfo, TranscriptItem } from "./types.js";
import type { Provider } from "../../config/profiles.js";
import type { ContentPart } from "../../client/types.js";
import { supportsVision, VISION_MODEL_IDS } from "../../config/profiles.js";
import { normalizeGatewayUrl } from "../../config/gateway_url.js";
import { InputStep } from "../onboarding/steps/InputStep.js";
import { getImageFromClipboard } from "../imagePaste.js";
import { classifyPath, isImagePath, detectImageFormat } from "../../tools/paths.js";
import type { ChoiceMeta } from "../../tools/types.js";
import { formatTabTitle } from "../tab_attention.js";
import { slashMatches } from "../../skills/skills.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// 权限模式的友好名(Shift+Tab 提示与状态栏共用),避免直接暴露内部枚举名。走 t() 跟随 locale。
const MODE_KEYS = new Set(["default", "bypassPermissions"]);
const modeLabel = (m: string): string => (MODE_KEYS.has(m) ? t("mode." + m) : m);
const MAX_LIVE_LINES = 12; // 流式动态区尾部行数的【上限】;实际取 liveCap(按屏高自适应)。完成后整段进 <Static>,故不丢内容。
const TOOL_OUT_CAP = 8; // 工具结果 ⎿ 子块默认最多显示几行(ctrl+o / --verbose 全显)
const REASONING_CAP = 6; // 思考块默认最多显示几行(ctrl+o / --verbose 全显)
// 这些工具的结果正文值得在 ⎿ 子块里展示(参考:Bash/Grep 显输出,Read 只显计数)。
const ECHO_OUTPUT = new Set(["Bash", "JobOutput", "Grep", "WebSearch", "WebFetch"]);

// 斜杠命令清单(补全菜单 + Tab 补全共用,单一真相源):命令名 + 顺序即菜单展示顺序。
// 每条描述走 i18n 键 cmd.<name>(精炼一行,参考 命令面板),渲染处用 t("cmd."+name) 取值。
const COMMAND_META: ReadonlyArray<string> = [
  "model", "mode", "skills", "init", "context", "context-window", "tasks", "mcp", "diff", "doctor",
  "review", "security-review", "hooks", "agents", "files", "memory", "permissions", "resume",
  "rewind", "branch", "rename", "export", "copy", "btw", "Config", "effort", "status", "plugin",
  "account", "simplify", "remember", "debug-session", "skillify", "batch",
  "loop", "theme", "lang", "bypass", "goal", "clear", "compact", "cost", "session",
  "audit", "help", "exit",
];
const SLASH_COMMANDS = COMMAND_META;
const MAX_SLASH_MENU = 10; // 菜单最多列几条,超出提示继续输入筛选(避免刷屏)
const ACCOUNT_ADD = /^\s*\/accounts?\s+add(?:\s|$)/;

// 剥离选项开头模型自带的枚举记号(A) / A. / A、 / 1) / 1. 等),避免和界面自动编号(1. 2. 3.)叠成「1. A) …」。
// 仅作展示用;返回给模型的值仍是原始选项串。要求字母/1-2位数字后紧跟分隔符,故「A and B」「go.mod」「C++」不会误删。
const stripEnum = (s: string): string => s.replace(/^\s*(?:[A-Za-z]|\d{1,2})[).、:：）]\s*/, "");

// 多个候选时补到公共前缀(shell 习惯:再按 Tab 看候选行)。
function commonPrefix(strs: string[]): string {
  if (!strs.length) return "";
  let p = strs[0]!;
  for (const s of strs) while (!s.startsWith(p)) p = p.slice(0, -1);
  return p;
}

// 从输入文本中提取 @图片路径(@path/to/image.png 等)。
function findImagePaths(text: string): string[] {
  const re = /@(\S+\.(?:png|jpe?g|gif|webp))/gi;
  const paths: string[] = [];
  let m;
  while ((m = re.exec(text)) !== null) paths.push(m[1]!);
  return paths;
}

// 空闲时底部轮换的轻提示(CC 风格:克制暗色一行,无 emoji)。运行中的"可排队"提示单独硬编码。
// 取末 n 行(流式动态区用,完成后整段会以 markdown 提交进 Static)。
// 取字符串末尾、【软换行后】不超过 n 个可见行的部分。
// 关键:动态区限高按【视觉行】算——一条逻辑长行在窄终端会折成 ceil(宽/列) 个视觉行。
// 只数 \n(旧实现)会漏算软换行,长行溢出动态区 → 触发 <Static> 重画 → 整屏闪 + 太极闪现。
// 从末尾往回累积视觉行,够 n 即停;命中上限时行首补 "…" 提示有截断。
export function tail(s: string, n: number, cols = 80): string {
  const w = Math.max(1, cols);
  const rowsOf = (ln: string) => Math.max(1, Math.ceil(displayWidth(ln) / w));
  const all = s.split("\n");
  let rows = 0;
  let i = all.length;
  while (i > 0) {
    const next = rows + rowsOf(all[i - 1]!);
    if (next > n) break;
    rows = next;
    i--;
  }
  if (i <= 0) return s; // 全部放得下
  return "…\n" + all.slice(i).join("\n");
}

const LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript",
  json: "json", py: "python", md: "markdown", sh: "bash", bash: "bash", go: "go", rs: "rust",
  java: "java", c: "c", h: "c", cpp: "cpp", css: "css", html: "html", yml: "yaml", yaml: "yaml", sql: "sql",
};
const langFromPath = (p: string): string => LANG[p.split(".").pop()?.toLowerCase() ?? ""] ?? "";
const toLines = (s: string): string[] => s.replace(/\n$/, "").split("\n");

// 工具动作词(toolStart 时参数尚在流式中,只有名字)——用于 live 进度行。
const VERB: Record<string, string> = {
  Read: "ui.verb.readFile", Grep: "ui.verb.grepFiles", Glob: "ui.verb.fileSearch",
  Bash: "ui.verb.execShell", JobOutput: "ui.verb.execPoll", JobStop: "ui.verb.execKill",
  Write: "ui.verb.writeFile", Edit: "ui.verb.editFile", MultiEdit: "ui.verb.multiEdit", WebSearch: "ui.verb.webSearch",
  WebFetch: "ui.verb.fetchUrl", TodoWrite: "ui.verb.todoWrite", AskUserQuestion: "ui.verb.askUser", agent: "ui.verb.agent",
};
const toolVerb = (name: string): string => (VERB[name] ? t(VERB[name]!) : name);

// 工具调用的"意图/命令"标签:展示意图而非工具名(Read → 读取 src/foo.ts)。
function activityLabel(name: string, argsJson: string): string {
  let a: Record<string, unknown> = {};
  try { a = JSON.parse(argsJson) as Record<string, unknown>; } catch {}
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const q = (v: unknown) => JSON.stringify(s(v));
  switch (name) {
    case "Read": return `${toolVerb(name)} ${s(a.path)}${a.offset ? ` :${a.offset}` : ""}`;
    case "Grep": return `${toolVerb(name)} ${q(a.pattern)}${a.glob ? ` (${s(a.glob)})` : ""}`;
    case "Glob": return `${toolVerb(name)} ${s(a.glob)}`;
    case "Bash": return `$ ${s(a.command).split("\n")[0]!.slice(0, 80)}`;
    case "JobOutput": return t("ui.tool.execPoll");
    case "JobStop": return t("ui.tool.execKill");
    case "Write": return `${toolVerb(name)} ${s(a.path)}`;
    case "Edit": return `${toolVerb(name)} ${s(a.path)}`;
    case "MultiEdit": return `${toolVerb(name)} ${s(a.path)}${Array.isArray(a.edits) ? t("ui.tool.editGroups", a.edits.length) : ""}`;
    case "WebSearch": return `${toolVerb(name)} ${q(a.query)}`;
    case "WebFetch": return `${toolVerb(name)} ${s(a.url)}`;
    case "TodoWrite": return t("ui.tool.todoWrite");
    case "AskUserQuestion": return toolVerb(name);
    case "Agent": return Array.isArray(a.tasks) ? t("ui.tool.agentParallel", a.tasks.length) : t("ui.tool.agentOne", s(a.task).slice(0, 50));
    case "Skill": return `Skill(${s(a.name) || "?"})`; // 入参名(name/slug,插件技能为 plugin:slug)
    default: return name;
  }
}

// 结果只留一行小结(内容做轻;详细结果由模型的后续思考/动作体现)。报错显示首行。
// Bash 结果末尾恒定拼一行 [exit N](exec_shell.ts)。0 = 成功,没有信息量(没报错就是隐含成功了),
// 纯噪音;非零 exit(或 [已中断]/[超时,已终止])才有诊断价值,原样保留。只影响【展示】,
// 不动 events.toolResult 收到的原始 content——model 看到的 context 完整不受影响。
function stripExitZeroLine(content: string): string {
  const lines = content.split("\n");
  if (lines.at(-1)?.trim() === "[exit 0]") return lines.slice(0, -1).join("\n");
  return content;
}

function resultDetail(name: string, ok: boolean, content: string): string {
  const lines = content.split("\n");
  if (!ok) return lines[0]!.slice(0, 120); // 报错首行
  const n = lines.length;
  switch (name) {
    case "Read": return t("ui.detail.lines", n);
    case "Grep": return content.startsWith("(") ? content : t("ui.detail.matches", n);
    case "Glob": return content.startsWith("(") ? content : t("ui.detail.found", n);
    case "Write": return t("ui.detail.lines", n); // 合成行数,不回显工具层中文(英文 locale 下不漏「N 行」)
    case "Bash": return lines.filter((l) => l.trim()).slice(-1)[0]?.slice(0, 100) ?? "";
    case "WebSearch": return content.startsWith("(") ? content : t("ui.detail.results", content.split("\n\n").length);
    case "WebFetch": return t("ui.detail.chars", content.length);
    case "Skill": { // 工具返回 `# Skill: <真实名>…`;找不到时返回"未找到 skill…"(也走 ok 分支)
      if (content.startsWith("未找到")) return lines[0]!.slice(0, 80);
      const m = content.match(/^# Skill:\s*(.+)$/m);
      return m ? t("ui.tool.skillLoaded", " " + m[1]!.trim()) : t("ui.tool.skillLoaded", "");
    }
    default: return ""; // memory/todo/ask 等:标签已足够
  }
}

export function App(deps: AppDeps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  // 输入、命令、恢复会话与流式事件都会刷新界面;标题未变时 setTitle 不写终端。
  useEffect(() => {
    deps.tabAttention?.setTitle?.(formatTabTitle(deps.welcome.info.cwd, deps.getTabName?.()));
  });
  const [bg, setBg] = useState(deps.welcome.bg); // /theme 运行时可切浅/深
  const c = (sem: Parameters<typeof semHex>[0]) => semHex(sem, bg);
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
  // 输入框:text + 光标位置合成一个 state,用函数式更新(避免同步连打/批处理下读到旧闭包值而丢字符)。
  const [field, setField] = useState<{ text: string; cursor: number }>({ text: "", cursor: 0 });
  const input = field.text;
  const displayedInput = input.replace(/^(\s*\/accounts?\s+add\s+)(\S+)/, (_, prefix: string, key: string) => prefix + "•".repeat(key.length));
  const cursor = field.cursor;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusInfo>(deps.getStatus());
  const [tick, setTick] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [approval, setApproval] = useState<{ requests: ApprovalRequest[]; resolve: (m: Map<string, ApprovalDecision>) => void } | null>(null);
  const [apIdx, setApIdx] = useState(0); // 审批进行到第几项(多个 gated 工具逐项决定)
  const apDecisions = useRef(new Map<string, ApprovalDecision>());
  // 审批【队列】:并发的审批请求(如两个并行的外部读)排队逐个显示,避免后者 setApproval 覆盖前者、
  // 丢掉前者 resolve 导致该工具调用永不返回、整回合死锁。
  const approvalQueue = useRef<{ requests: ApprovalRequest[]; resolve: (m: Map<string, ApprovalDecision>) => void }[]>([]);
  const showingApproval = useRef(false);
  const startNextApproval = () => {
    const next = approvalQueue.current.shift();
    if (!next) { showingApproval.current = false; setApproval(null); return; }
    showingApproval.current = true;
    apDecisions.current = new Map();
    setApIdx(0);
    setApproval({ requests: next.requests, resolve: next.resolve });
    const first = next.requests[0];
    if (first) {
      deps.tabAttention?.mark();
      const suffix = next.requests.length > 1 ? `等${next.requests.length}项` : "";
      deps.notify?.("dao", `待确认:${first.toolName}${suffix}`);
    }
  };
  const [ask, setAsk] = useState<{ question: string; resolve: (s: string) => void; account?: boolean } | null>(null);
  const [askInput, setAskInput] = useState("");
  const [keyPrompt, setKeyPrompt] = useState<{ title: string; resolve: (key: string) => void } | null>(null);
  // Shift+Tab 切权限模式后,在输入框下方短暂提示(不进 transcript scrollback);约 2.5s 后淡出。
  const [modeHint, setModeHint] = useState<string | null>(null);
  const modeHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ctrl+C 退出需连按两次(防误触):首次按下只提示+计时,2s 内再按一次才真退出;超时则回到未武装态。
  const [exitArmed, setExitArmed] = useState(false);
  const exitArmedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (exitArmedTimer.current) clearTimeout(exitArmedTimer.current); }, []);
  // 结构化选择(AskUserQuestion 带 options):单选用 数字/↑↓ + Enter;多选用 checkbox(空格/数字切换 + Enter)。
  // 自动附"其他(自己输入)"(进 askInput 子模式)与"先讨论一下"两项。
  const [choice, setChoice] = useState<{ question: string; options: string[]; details: (string | undefined)[]; header?: string; progress?: string; multi: boolean; resolve: (s: string) => void } | null>(null);
  const [choiceIdx, setChoiceIdx] = useState(0);
  const [choiceChecked, setChoiceChecked] = useState<Set<number>>(new Set()); // 多选已勾选的下标
  const [choiceWarn, setChoiceWarn] = useState(false); // 多选下空集回车 → 提示先勾选,而非静默提交
  const [resumePick, setResumePick] = useState<{ items: { id: string; label: string }[]; idx: number } | null>(null); // /resume 会话选择器
  // /account 账户选择器:switch 模式列出账户 + ➕添加 + 🗑删除;delete 模式只列账户,选中即删。
  const [accountPick, setAccountPick] = useState<{ items: { name: string; active: boolean; detail: string }[]; idx: number; mode: "switch" | "delete" } | null>(null);
  const [accountProgress, setAccountProgress] = useState<"validating" | "fetchingModels" | "updating" | null>(null);
  const [skillPick, setSkillPick] = useState<{ items: { name: string; on: boolean; source: string; detail: string }[]; idx: number; showBundled: boolean } | null>(null);
  const [modelPick, setModelPick] = useState<{ items: { model: string; active: boolean }[]; idx: number; source: "loading" | "local" | "account" | "plan" } | null>(null);
  const modelRequest = useRef(0);
  // Ctrl+G 唤出的对话导航面板:列出所有用户消息(摘要),↑↓ 选择、Enter 跳转(回看那轮对话)、Esc 关闭。
  const [jumpPick, setJumpPick] = useState<{ idx: number } | null>(null);
  // 回看模式:Enter 跳转后激活,在动态区渲染选中的那轮历史对话(只读);Esc 退出回到当前 transcript。
  // 不把历史条目 push 进 items(那会污染 scrollback 且无法撤销),而是临时切到只读视图。
  const [reviewMode, setReviewMode] = useState<TranscriptItem[] | null>(null);
  // 添加账户流程里的 provider 选择器(↑↓选/⏎确认/Esc取消),resolve(null) 表示取消。
  // "custom" 是自定义网关(OpenAI 兼容,如京东 llm-gw)分支——不新增 Provider 枚举值,落盘仍用 deepseek 请求路径。
  const [providerPick, setProviderPick] = useState<{ items: { provider: Provider | "custom"; label: string }[]; idx: number; resolve: (p: Provider | "custom" | null) => void } | null>(null);
  // 自定义网关:填完 baseUrl+token 后拉 /models 列表让用户 ↑↓ 选 model(resolve(null)=取消)。
  const [gwModelPick, setGwModelPick] = useState<{ items: string[]; idx: number; resolve: (m: string | null) => void } | null>(null);
  const CHOICE_DONE = t("ui.choice.done"); // 多选专用:回车在此行提交;在正常项上回车=勾选
  const CHOICE_FILL = t("ui.choice.fill");
  const CHOICE_DISCUSS = t("ui.choice.discuss");
  const controllerRef = useRef<AbortController | null>(null);
  const lastSubmitRef = useRef(""); // 最近一次用户提交的文本;ESC 中断后回填输入框,避免重打
  const wordBaseRef = useRef(0); // 本回合 spinner 道家动词的随机起点(daoVerb 据此 + tick 轮换)
  const reasoningRef = useRef(""); // 本次模型响应累积的思考(同步提交,保证"思考在前、答案在后")
  // 大段粘贴折叠:输入框/历史里显示 [粘贴#N +M行] 或 [图片#N] 占位,提交时再展开喂模型。
  // 值类型:string=文本粘贴(展开为字符串);ContentPart[]=图片粘贴(展开为多模态数组)。
  const pasteRef = useRef<Map<string, string | ContentPart[]>>(new Map());
  const pasteSeqRef = useRef(0);
  // 会话内 /loop:定时把 prompt 排进 queued(空闲时自动跑);退出时清理。
  const loopRef = useRef<{ prompt: string; timer: ReturnType<typeof setInterval> } | null>(null);
  useEffect(() => () => { if (loopRef.current) clearInterval(loopRef.current.timer); }, []);
  const expandPastes = (s: string): string | ContentPart[] => {
    // 如果含图片占位符,展开为 ContentPart[];否则仍是 string(绝大多数场景,不破坏现有逻辑)。
    let hasImage = false;
    let out = s;
    for (const [ph, val] of pasteRef.current) {
      if (!s.includes(ph)) continue;
      if (Array.isArray(val)) {
        hasImage = true;
        // 图片占位符:把输入文本按占位符切分,文字部分 → text part,图片部分 → image_url part
        const before = out.slice(0, out.indexOf(ph));
        const after = out.slice(out.indexOf(ph) + ph.length);
        const parts: ContentPart[] = [];
        if (before) parts.push({ type: "text", text: before });
        parts.push(...val);
        if (after) {
          // after 里可能还有别的占位符或文字;递归展开后追加
          const expanded = expandPastes(after);
          if (typeof expanded === "string") parts.push({ type: "text", text: expanded });
          else parts.push(...expanded);
        }
        return parts.length ? parts : s;
      }
      out = out.split(ph).join(val);
    }
    return hasImage ? out : out;
  };
  // transcript 回显用:把粘贴占位符展开成【预览】(首行 + 行数),让用户看见自己粘了什么,又不刷屏。
  const pastePreview = (s: string) => {
    let out = s;
    for (const [ph, val] of pasteRef.current) {
      if (!out.includes(ph)) continue;
      if (Array.isArray(val)) {
        // 图片占位符:显示 [图片(仅模型可见)] 标记
        out = out.split(ph).join(t("ui.paste.imagePlaceholder", ph));
      } else {
        const normalized = val.replace(/\r\n/g, "\n").replace(/\n+$/, "");
        const lines = normalized ? normalized.split("\n") : [];
        const head = lines[0]?.slice(0, 100) ?? "";
        out = out.split(ph).join(t("ui.paste.preview", lines.length, head, head.length >= 100 || lines.length > 1 ? "…" : ""));
      }
    }
    return out;
  };
  const busyRef = useRef(false);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  const [taskTick, setTaskTick] = useState(0); // 后台任务状态变化计数(驱动通知处理/计数刷新)
  const [agentTasksOpen, setAgentTasksOpen] = useState(false);
  const [schedulerStatus, setSchedulerStatus] = useState(deps.scheduler?.status());
  const [bgRunning, setBgRunning] = useState(0);
  const [bgShells, setBgShells] = useState(0);
  const [queued, setQueued] = useState<string[]>([]); // 运行中排队的用户输入(steering)
  const [expanded, setExpanded] = useState(!!deps.verbose); // ctrl+o 展开全量(--verbose 启动时默认开)
  const history = useRef<string[]>([]);
  const histIdx = useRef<number>(-1); // -1 = 不在历史浏览中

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

  // spinner / elapsed 计时(仅 busy 时)。
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((x) => x + 1), 90);
    return () => clearInterval(t);
  }, [busy]);

  // 注册审批 / 提问模态,供 index 的 gate 与 ctx.ask 委派。
  useEffect(() => {
    const approvalPrompt: ApprovalPrompt = (requests) =>
      new Promise((resolve) => {
        approvalQueue.current.push({ requests, resolve }); // 入队
        if (!showingApproval.current) startNextApproval(); // 空闲则显示队首,否则排队(防并发覆盖死锁)
      });
    const askUser = (question: string) =>
      new Promise<string>((resolve) => {
        setAsk({ question, resolve });
        deps.tabAttention?.mark();
        deps.notify?.("dao", `待回答:${question.slice(0, 60)}`);
      });
    const askChoice = (question: string, options: string[], multi?: boolean, meta?: ChoiceMeta) =>
      new Promise<string>((resolve) => {
        // 去重:剔掉模型误写的"其他/先讨论/完成"——这几项 dao 会自动追加,否则会重复(如两个"先讨论一下")。
        // 纯字符串精确匹配拦不住模型的同义改写(如"以上都不是"/"None of the above"),
        // 故额外收一批已知常见变体做精确匹配(非模糊/子串,避免误伤真实业务选项)。
        const norm = (s: string) => s.trim().replace(/^\d+[.、)]\s*/, "").toLowerCase();
        const KNOWN_VARIANTS = [
          CHOICE_FILL, CHOICE_DISCUSS, CHOICE_DONE,
          "其他", "其它", "以上都不是", "以上都不对", "都不是", "自定义", "自己输入", "手动输入",
          "other", "none of the above", "none of these", "something else", "custom",
        ];
        const reserved = new Set(KNOWN_VARIANTS.map(norm));
        const keep = options.map((o, i) => [o, meta?.details?.[i]] as const).filter(([o]) => !reserved.has(norm(o)));
        setChoice({ question, options: keep.map(([o]) => o), details: keep.map(([, d]) => d), header: meta?.header, progress: meta?.progress, multi: !!multi, resolve });
        setChoiceIdx(0); setChoiceChecked(new Set()); setChoiceWarn(false);
        deps.tabAttention?.mark();
        deps.notify?.("dao", `待选择:${question.slice(0, 60)}`);
      });
    deps.register({ approvalPrompt, askUser, askChoice });
  }, [deps]);

  function makeEvents(): TurnEvents {
    return {
      // 收到推理/正文 = 模型又在思考/生成了:清掉上一个工具的活动标签,
      // 否则 live 行会一直显示陈旧的"搜索…"(工具早结束、其实在生成),误导成"卡在搜索"。
      reasoning: (chunk) => { reasoningRef.current += chunk; setLive((l) => (l ? { ...l, reasoning: l.reasoning + chunk, lastActivity: "" } : l)); },
      content: (chunk) => setLive((l) => (l ? { ...l, content: l.content + chunk, lastActivity: "" } : l)),
      toolStart: (call) =>
        setLive((l) =>
          l ? { ...l, tools: [...l.tools, call.name], toolCount: l.toolCount + 1, lastActivity: toolVerb(call.name) } : l,
        ),
      toolResult: (call, msg) => {
        const contentStr = typeof msg.content === "string" ? msg.content : "";
        const ok = !contentStr.startsWith("Error") && !contentStr.includes("拒绝");
        const name = call.function.name;
        let pushed = false;
        if (ok && (name === "Edit" || name === "MultiEdit")) {
          // edit/MultiEdit:红绿 diff(行号来自工具结果,高亮在 Row 渲染)。
          try {
            const a = JSON.parse(call.function.arguments) as { path?: string; old_string?: string; new_string?: string; edits?: Array<{ old_string: string; new_string: string }> };
            const path = String(a.path ?? "");
            // 收集所有 ```diff 块(Edit:1 个;MultiEdit:每编辑 1 个)
            const allDm = [...contentStr.matchAll(/```diff\n([\s\S]*?)\n```/g)];
            const rows = allDm.length ? allDm.flatMap(m => m[1]!.split("\n")) : undefined;
            const rm = name === "MultiEdit" && a.edits
              ? Array.from({ length: a.edits.length }, () => "")
              : toLines(String(a.old_string ?? ""));
            const ad = name === "MultiEdit" && a.edits
              ? Array.from({ length: a.edits.length }, () => "")
              : toLines(String(a.new_string ?? ""));
            pushItem({ id: nextId(), kind: "diff", path, removed: rm, added: ad, lang: langFromPath(path), startLine: undefined, rows });
            pushed = true;
          } catch { /* 参数非 JSON,退回轻量工具行 */ }
        }
        if (!pushed && ok && name === "TodoWrite") {
          // todo:渲染成复选框清单(参考),就地体现进度。
          pushItem({ id: nextId(), kind: "todo", items: parseTodoResult(contentStr) });
          pushed = true;
        }
        if (!pushed) {
          // 始终存全量 output/rawArgs(供 ctrl+o 展开);echo 标记默认是否显示输出(Bash/grep 等显,Read 只显计数)。
          const displayStr = name === "Bash" ? stripExitZeroLine(contentStr) : contentStr;
          const output = displayStr.trim() ? displayStr.split("\n") : undefined;
          pushItem({
            id: nextId(), kind: "tool",
            label: activityLabel(name, call.function.arguments),
            detail: resultDetail(name, ok, displayStr), ok, output,
            echo: ECHO_OUTPUT.has(name),
            rawArgs: call.function.arguments,
          });
        }
        setLive((l) => (l ? { ...l, tools: l.tools.filter((n) => n !== name) } : l));
      },
      assistantDone: (msg) => {
        // 顺序保证:先提交思考(暗色 ✻ 块),再提交答案——两次 pushItem 同步执行,
        // 不能放进 setLive 更新器里(会被延迟到 assistant 之后,导致"思考跑到答案后面")。
        if (reasoningRef.current.trim()) pushItem({ id: nextId(), kind: "reasoning", text: reasoningRef.current });
        if (typeof msg.content === "string" && msg.content.trim()) {
          pushItem({ id: nextId(), kind: "assistant", text: msg.content });
        }
        reasoningRef.current = "";
        setLive((l) => (l ? { ...l, reasoning: "", content: "" } : l));
        setStatus(deps.getStatus());
      },
      notice: (text) => {
        const t = text.trim();
        if (t) pushItem({ id: nextId(), kind: "notice", text: t });
      },
      // 排队的补充输入真正被下一个工具轮消费时触发(而非敲回车排队的那一刻)——这时才展示成
      // 一条真正的 user 消息,并把本地排队镜像的队首去掉(FIFO,和入队顺序一一对应)。
      userMessage: (text) => {
        pushItem({ id: nextId(), kind: "user", text: pastePreview(text) });
        setQueued((q) => q.slice(1));
      },
    };
  }

  async function onSubmit(raw: string) {
    const text = raw.trim(); // 展示用(可能含 [粘贴#N] 占位)
    const full = expandPastes(text); // 喂模型/命令用(占位展开:文本 → string,图片 → ContentPart[])
    setField({ text: "", cursor: 0 });
    if (!text) return;
    const addingAccount = typeof full === "string" && ACCOUNT_ADD.test(full);
    if (addingAccount) {
      for (const token of pasteRef.current.keys()) if (text.includes(token)) pasteRef.current.delete(token);
    } else {
      lastSubmitRef.current = text;
      history.current.push(text);
    }
    histIdx.current = -1;
    // 命令路径只用文本;图片内容不走命令(不可能用图片 /clear)。
    // 只有"/"后紧跟不含空格/斜杠的一个词(到空白或结尾为止)才算像命令——单纯 text.startsWith("/")
    // 会把粘贴/拖进来的绝对路径(如 /Users/xxx/Desktop/a.jpeg,同样以 "/" 开头)也当命令处理,
    // 送进 dispatchCommand 找不到匹配,报一句不知所云的"未知命令:/Users/..."。路径这类不像命令的
    // 内容直接落到下面当普通文本发送,让模型看到原文自己判断,而不是被命令分发拦在半路报错。
    const looksLikeSlashCommand = /^\/[^\s/]+(\s|$)/.test(text);
    if (typeof full === "string" && (looksLikeSlashCommand || addingAccount)) {
      // Only commands that may mutate execution/history need to stop the turn.
      if (commandNeedsPause(full)) {
        deps.scheduler?.pause();
        await deps.scheduler?.settled();
      }
      const [name, ...commandArgs] = full.trim().slice(1).split(/\s+/);
      if (name === "theme") {
        const next = bg === "dark" ? "light" : "dark";
        setBg(next);
        // 仅本会话临时覆盖;不落盘——下次启动仍按终端背景自动探测(纯自动适配)。
        pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.themeSwitched", next === "light" ? t("ui.theme.light") : t("ui.theme.dark")) });
        return;
      }
      // /lang [zh|en]:无参切换,带参校验;立即生效(整个 TUI 文案走 t(),后续渲染即换语言)+持久化。
      if (name === "lang") {
        const arg0 = text.split(/\s+/)[1]?.toLowerCase();
        const raw = arg0 === "zh" || arg0 === "en" ? arg0 : arg0 ? "" : (getLang() === "zh" ? "en" : "zh");
        if (raw !== "zh" && raw !== "en") {
          pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.langInvalid", text.split(/\s+/)[1] ?? "") });
          return;
        }
        const next: Lang = raw;
        setLang(next);
        void switchLang(next);
        // 切换后的确认提示用【新语言】渲染,本身就是生效演示。
        pushItem({ id: nextId(), kind: "notice", text: next === "zh" ? "已切换语言:中文(/lang 再切回;已保存,重启后仍生效)" : "Language switched: English (/lang to toggle back; saved, persists after restart)" });
        return;
      }
      if (name === "loop") {
        const parts = full.trim().split(/\s+/);
        const arg = parts[1];
        if (!arg || arg === "off") {
          if (loopRef.current) { clearInterval(loopRef.current.timer); loopRef.current = null; pushItem({ id: nextId(), kind: "notice", text: t("ui.loop.stopped") }); }
          else pushItem({ id: nextId(), kind: "notice", text: t("ui.loop.usageFull") });
          return;
        }
        const m = /^(\d+)(s|m|h)$/.exec(arg);
        const loopPrompt = parts.slice(2).join(" ").trim();
        if (!m || !loopPrompt) { pushItem({ id: nextId(), kind: "notice", text: t("ui.loop.usage") }); return; }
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
        pushItem({ id: nextId(), kind: "notice", text: t("ui.loop.started", arg, loopPrompt.slice(0, 40)) });
        return;
      }
      // /resume 无参:弹出可上下选择的会话列表(选中即载入,无需再输命令);带 id 时直接载入。两路都经 loadResume(会重放末段对话)。
      if (name === "resume") {
        const rid = text.split(/\s+/)[1];
        if (!rid) {
          const list = deps.listResume?.() ?? [];
          if (!list.length) { pushItem({ id: nextId(), kind: "notice", text: t("ui.resume.none") }); return; }
          setResumePick({ items: list, idx: 0 });
          return;
        }
        loadResume(rid);
        return;
      }
      if (name === "account" || name === "accounts") {
        if (!commandArgs.length) { openAccountPicker(); return; }
        if (addingAccount && commandArgs.length === 1) { void runAddAccount(); return; }
      }
      // /skills 无参 → 弹技能选择器(逐个开关 + 批量);带参(off/on/bundled…)落到 runCommand 文本路径。
      if (name === "skills" && !text.trim().split(/\s+/)[1] && deps.listSkills) { openSkillPicker(); return; }
      if (name === "model" && !commandArgs.length && (deps.listAccountModels || deps.listModels)) { void openModelPicker(); return; }
      let res: Awaited<ReturnType<typeof deps.runCommand>>;
      try {res=await deps.runCommand(full);}catch(error){pushItem({id:nextId(),kind:"notice",text:String(error)});return;}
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
      if (res.output) pushItem({ id: nextId(), kind: "notice", text: res.output });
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
          pushItem({ id: nextId(), kind: "notice", text: `⚠ 当前模型 ${currentModel} 不支持图片输入,图片已忽略。可用: ${VISION_MODEL_IDS.join(", ")}` });
          await runAgentTurn(full);
          return;
        }
        const parts: ContentPart[] = [{ type: "text", text: full }];
        const root = process.cwd();
        let loaded = 0;
        for (const imgPath of imagePaths) {
          try {
            const { abs, external } = classifyPath(root, imgPath);
            if (external) { pushItem({ id: nextId(), kind: "notice", text: `⚠ 图片 ${imgPath} 在工作区外,已跳过。` }); continue; }
            const buf = await fs.readFile(abs);
            if (buf.length > 5 * 1024 * 1024) { pushItem({ id: nextId(), kind: "notice", text: `⚠ 图片 ${imgPath} 超过 5MB,已跳过。` }); continue; }
            const ext = path.extname(abs).toLowerCase().slice(1);
            const mediaType = ext === "jpg" ? "image/jpeg" : ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
            parts.push({ type: "image_url", image_url: { url: `data:${mediaType};base64,${buf.toString("base64")}` } });
            loaded++;
          } catch { continue; }
        }
        if (loaded > 0) { await runAgentTurn(parts); return; }
      }
    }
    // 图片粘贴内容:检查当前模型是否支持图片;不支持则只发文字部分并提示用户。
    if (Array.isArray(full)) {
      const currentModel = deps.getStatus().model;
      if (!supportsVision(currentModel)) {
        const textOnly = full.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(" ").trim();
        pushItem({ id: nextId(), kind: "notice", text: `⚠ 当前模型 ${currentModel} 不支持图片输入,图片已忽略。可用支持图片的模型: ${VISION_MODEL_IDS.join(", ")}` });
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
      pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.error", (e as Error).message) });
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
    if (res.output) pushItem({ id: nextId(), kind: "notice", text: res.output });
    setStatus(deps.getStatus());
    }catch(error){pushItem({id:nextId(),kind:"notice",text:String(error)});}
  };

  const askLine = (question: string) => new Promise<string>((resolve) => setAsk({ question, resolve, account: true }));
  // 密钥由首启共用的 InputStep 自行收集,不经过通用问答、输入历史或聊天转录。
  const askKey = (title: string) => new Promise<string>((resolve) => setKeyPrompt({ title, resolve }));
  const reasonText = (r?: string) => r === "no_models" ? t("validate.reason.no_models") :
    t(["invalid", "unreachable", "http"].includes(r ?? "") ? `ui.reason.${r}` : "ui.reason.unknown");
  const askProvider = () => new Promise<Provider | "custom" | null>((resolve) => setProviderPick({
    items: [
      { provider: "deepseek", label: t("ui.account.providerLabel.deepseek") },
      { provider: "qianfan", label: t("ui.account.providerLabel.qianfan") },
      { provider: "volcengine", label: t("ui.account.providerLabel.volcengine") },
      { provider: "zhipu", label: t("ui.account.providerLabel.zhipu") },
      { provider: "openai", label: t("ui.account.providerLabel.openai") },
      { provider: "custom", label: t("ui.account.providerLabel.custom") },
    ],
    idx: 0,
    resolve,
  }));
  // 自定义网关拉取的模型列表选择器(↑↓选/⏎确认/Esc取消)。列表为空时调用方不会调它(走手动输入)。
  const askGatewayModel = (items: string[]) => new Promise<string | null>((resolve) => setGwModelPick({ items, idx: 0, resolve }));
  // 内置账户粘贴密钥即可连接。自定义网关另需地址和模型。
  const runAddAccount = async () => {
    const provider = await askProvider();
    if (!provider) { pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.cancelled") }); return; }
    let baseUrl: string | undefined;
    if (provider === "custom") {
      while (!baseUrl) {
        const address = (await askLine(t("ui.account.baseUrlPrompt"))).trim();
        if (!address) { pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.cancelled") }); return; }
        baseUrl = normalizeGatewayUrl(address) ?? undefined;
        if (!baseUrl) pushItem({ id: nextId(), kind: "notice", text: t("onboard.gateway.invalidUrl") });
      }
    }
    const key = await askKey(t("ui.account.pastePrompt", t(`ui.account.providerLabel.${provider}`)));
    if (!key) { pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.cancelled") }); return; }
    let model: string | undefined;
    if (baseUrl) {
      setAccountProgress("fetchingModels");
      const models = await deps.fetchGatewayModels?.(baseUrl, key).catch(() => []) ?? [];
      setAccountProgress(null);
      if (models.length === 1) model = models[0];
      else if (models.length > 1) model = (await askGatewayModel(models)) ?? undefined;
      else model = (await askLine(t("ui.account.modelPrompt"))).trim();
      if (!model) { pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.cancelled") }); return; }
    }
    setAccountProgress("validating");
    const r = await deps.addAccount?.(key, undefined, provider === "custom" ? "deepseek" : provider, baseUrl, model).catch(() => undefined);
    setAccountProgress(null);
    pushItem({ id: nextId(), kind: "notice", text: r?.ok ? t("ui.account.added", r.name ?? "") : t("ui.account.addFailed", reasonText(r?.reason)) });
    setStatus(deps.getStatus());
  };
  const openAccountPicker = () => {
    const list = deps.listAccounts?.() ?? [];
    if (!list.length) { void runAddAccount(); return; } // 无账户 → 直接走添加
    setAccountPick({ items: list, idx: 0, mode: "switch" });
  };
  const updateAccount = async (name: string, action: "switch" | "remove") => {
    setAccountPick(null);
    setAccountProgress("updating");
    let message: string;
    try {
      const update = action === "switch" ? deps.switchAccount : deps.removeAccount;
      const ok = update && (await update(name)) !== false;
      message = ok ? t(action === "switch" ? "ui.account.switched" : "ui.account.removed", name) : t("ui.account.updateFailed", name);
    } catch {
      message = t("ui.account.updateFailed", name);
    }
    setAccountProgress(null);
    pushItem({ id: nextId(), kind: "notice", text: message });
    setStatus(deps.getStatus());
  };
  // skill 选择器:默认只列【已安装的第三方】技能;内置默认隐藏,批量开关全走快捷键。
  const isBundledSkill = (s: { source: string }) => s.source.startsWith("内置");
  const openSkillPicker = () => {
    const list = deps.listSkills?.() ?? [];
    if (!list.length) { pushItem({ id: nextId(), kind: "notice", text: t("ui.skill.none") }); return; }
    setSkillPick({ items: list, idx: 0, showBundled: false });
  };
  const openModelPicker = async () => {
    const request = ++modelRequest.current;
    setModelPick({ items: [], idx: 0, source: "loading" });
    const catalog = await deps.listAccountModels?.().catch(() => null);
    if (request !== modelRequest.current) return;
    const active = deps.getStatus().model;
    const items = catalog ? catalog.models.map((model) => ({ model, active: model === active })) : deps.listModels?.() ?? [];
    setModelPick({ items, idx: Math.max(0, items.findIndex((m) => m.active)), source: catalog?.source ?? "local" });
  };

  useInput((ch, key) => {
    // Ink 会去掉焦点序列的 ESC 前缀。先消费,防止 [I/[O 混进输入或触发模态操作。
    if (ch === "[I") { deps.tabAttention?.clear(); return; }
    if (ch === "[O") return;
    deps.tabAttention?.clear(); // 不支持焦点事件的终端,首次按键也能清除。
    if (accountProgress || keyPrompt) return;
    if (accountPick) {
      const accts = accountPick.items, nA = accts.length;
      // switch 模式额外两行动作:➕添加 / 🗑删除;delete 模式只列账户。
      const rowCount = accountPick.mode === "switch" ? nA + 2 : nA;
      const move = (d: number) => setAccountPick((p) => p && { ...p, idx: Math.max(0, Math.min(rowCount - 1, p.idx + d)) });
      if (key.upArrow) { move(-1); return; }
      if (key.downArrow) { move(1); return; }
      if (key.escape) {
        if (accountPick.mode === "delete") { setAccountPick((p) => p && { ...p, mode: "switch", idx: 0 }); return; } // 删除模式 Esc → 退回切换
        setAccountPick(null); return;
      }
      if (key.return || (ch && /[1-9]/.test(ch))) {
        const i = ch && /[1-9]/.test(ch) ? Number(ch) - 1 : accountPick.idx;
        if (i < 0 || i >= rowCount) return;
        if (accountPick.mode === "switch") {
          if (i < nA) { void updateAccount(accts[i]!.name, "switch"); return; }
          if (i === nA) { setAccountPick(null); void runAddAccount(); return; } // ➕ 添加
          setAccountPick((p) => p && { ...p, mode: "delete", idx: 0 }); return; // 🗑 删除 → 进删除模式
        } else {
          void updateAccount(accts[i]!.name, "remove"); return;
        }
      }
      return;
    }
    if (skillPick) {
      const all = skillPick.items;
      const visible = skillPick.showBundled ? all : all.filter((s) => !isBundledSkill(s));
      const nV = visible.length;
      const refresh = (extra: Partial<typeof skillPick> = {}) =>
        setSkillPick((p) => p && { ...p, items: deps.listSkills?.() ?? p.items, ...extra }); // 刷新状态、留在选择器
      if (key.escape) { setSkillPick(null); return; }
      if (key.upArrow) { setSkillPick((p) => p && { ...p, idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setSkillPick((p) => p && { ...p, idx: Math.min(Math.max(0, nV - 1), p.idx + 1) }); return; }
      if (ch === "t") { setSkillPick((p) => p && { ...p, showBundled: !p.showBundled, idx: 0 }); return; } // 显/隐内置
      if (ch === "a" || ch === "A") { deps.batchSkills?.("all", ch === "a"); refresh(); return; }       // 全部 开/关
      if (ch === "b" || ch === "B") { deps.batchSkills?.("bundled", ch === "b"); refresh({ showBundled: true }); return; } // 内置 开/关(顺便显示)
      if (ch === "i" || ch === "I") { deps.batchSkills?.("installed", ch === "i"); refresh(); return; }  // 安装 开/关
      if (key.return || (ch && /[1-9]/.test(ch))) {
        const i = ch && /[1-9]/.test(ch) ? Number(ch) - 1 : skillPick.idx;
        if (i < 0 || i >= nV) return;
        const s = visible[i]!; deps.setSkillEnabled?.(s.name, !s.on); refresh(); // 翻转选中
        return;
      }
      return;
    }
    if (modelPick) {
      const items = modelPick.items, n = items.length;
      if (key.escape) { modelRequest.current++; setModelPick(null); return; }
      if (!n) return;
      if (key.upArrow) { setModelPick((p) => p && { ...p, idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setModelPick((p) => p && { ...p, idx: Math.min(n - 1, p.idx + 1) }); return; }
      if (key.return || (ch && /[1-9]/.test(ch))) {
        const i = ch && /[1-9]/.test(ch) ? Number(ch) - 1 : modelPick.idx;
        if (i < 0 || i >= n) return;
        const m = items[i]!.model;
        setModelPick(null);
        void Promise.resolve(deps.runCommand("/model " + m)).then(res=>{
        if (res.output) pushItem({ id: nextId(), kind: "notice", text: res.output });
        setStatus(deps.getStatus());
        }).catch(error=>pushItem({id:nextId(),kind:"notice",text:String(error)}));
        return;
      }
      return;
    }
    if (providerPick) {
      const items = providerPick.items, n = items.length;
      if (key.escape) { providerPick.resolve(null); setProviderPick(null); return; }
      if (key.upArrow) { setProviderPick((p) => p && { ...p, idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setProviderPick((p) => p && { ...p, idx: Math.min(n - 1, p.idx + 1) }); return; }
      if (key.return || (ch && /[1-9]/.test(ch))) {
        const i = ch && /[1-9]/.test(ch) ? Number(ch) - 1 : providerPick.idx;
        if (i < 0 || i >= n) return;
        const chosen = items[i]!.provider;
        providerPick.resolve(chosen);
        setProviderPick(null);
        return;
      }
      return;
    }
    if (gwModelPick) {
      const items = gwModelPick.items, n = items.length;
      if (key.escape) { gwModelPick.resolve(null); setGwModelPick(null); return; }
      if (key.upArrow) { setGwModelPick((p) => p && { ...p, idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setGwModelPick((p) => p && { ...p, idx: Math.min(n - 1, p.idx + 1) }); return; }
      if (key.return || (ch && /[1-9]/.test(ch))) {
        const i = ch && /[1-9]/.test(ch) ? Number(ch) - 1 : gwModelPick.idx;
        if (i < 0 || i >= n) return;
        gwModelPick.resolve(items[i]!);
        setGwModelPick(null);
        return;
      }
      return;
    }
    if (resumePick) {
      const n = resumePick.items.length;
      if (key.upArrow) { setResumePick((p) => p && { ...p, idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setResumePick((p) => p && { ...p, idx: Math.min(n - 1, p.idx + 1) }); return; }
      if (ch && /[1-9]/.test(ch)) { const i = Number(ch) - 1; if (i < n) { const id = resumePick.items[i]!.id; setResumePick(null); loadResume(id); } return; }
      if (key.return) { const id = resumePick.items[resumePick.idx]!.id; setResumePick(null); loadResume(id); return; }
      if (key.escape) { setResumePick(null); pushItem({ id: nextId(), kind: "notice", text: t("ui.resume.cancelled") }); return; }
      return;
    }
    if (approval) {
      if (key.escape) {
        // ESC 中断:当前 + 队列里所有待审批一律 deny(空 Map=全拒),清队列,打断回合让位给用户。
        approval.resolve(new Map());
        for (const q of approvalQueue.current) q.resolve(new Map());
        approvalQueue.current = [];
        showingApproval.current = false;
        apDecisions.current = new Map();
        setApproval(null);
        controllerRef.current?.abort(); deps.scheduler?.pause();
        return;
      }
      const reqAp = approval.requests[apIdx];
      // 没有可记的键(硬黑名单/工具自检)→ 只接受"仅本次"。
      const noAlways = !!reqAp?.noPersist || !!reqAp?.dangerous;
      const d: ApprovalDecision | null =
        ch === "y" ? "once" : ch === "s" ? (noAlways ? null : "session") : ch === "a" ? (noAlways ? null : "always") : ch === "n" ? "deny" : null;
      if (d) {
        const req = approval.requests[apIdx];
        if (req) apDecisions.current.set(req.id, d);
        if (apIdx + 1 < approval.requests.length) {
          setApIdx(apIdx + 1); // 还有下一项,继续逐个决定
        } else {
          approval.resolve(new Map(apDecisions.current));
          startNextApproval(); // 解决当前 → 显示队列中的下一个(若有),否则关闭
        }
      }
      return;
    }
    if (choice) {
      const nOpt = choice.options.length;
      // 多选多出一行"✓ 完成"用于提交;正常项上回车=勾选,故需要独立的提交入口。
      const extras = choice.multi ? [CHOICE_DONE, CHOICE_FILL, CHOICE_DISCUSS] : [CHOICE_FILL, CHOICE_DISCUSS];
      const allOpts = [...choice.options, ...extras];
      const doneRowIdx = choice.multi ? nOpt : -1;
      const fillIdx = nOpt + (choice.multi ? 1 : 0);
      const discussIdx = nOpt + (choice.multi ? 2 : 1);
      // 用户的选择/输入要反显到 transcript(和主输入框 onSubmit 一样),否则用户看不到自己答了什么。
      const done = (val: string) => {
        pushItem({ id: nextId(), kind: "user", text: val });
        choice.resolve(val);
        setChoice(null);
        setAskInput("");
        setChoiceChecked(new Set());
        setChoiceWarn(false);
      };
      // 选"先讨论一下":把讨论意向作 tool 结果返回给模型,让模型据此收尾(生成回复而非继续干活)。
      // 不 abort——abort 会打断模型,导致模型看不到 tool 结果、无法生成"好的,我们讨论一下"这类收尾回复。
      const discuss = () => { done(t("ui.choice.discussValue")); };
      const toggle = (i: number) => { setChoiceWarn(false); setChoiceChecked((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; }); };
      const submitMulti = () => { // 提交已勾选;空集不静默提交,提示先勾选(避免误触丢问题)
        const picked = [...choiceChecked].sort((a, b) => a - b).map((i) => choice.options[i]!);
        if (!picked.length) { setChoiceWarn(true); return; }
        done(picked.join(", "));
      };
      const submitFill = () => { // 提交"自己输入"行的自由文本(多选则并入已勾选项)
        const custom = askInput.trim();
        if (choice.multi) {
          const picked = [...choiceChecked].sort((a, b) => a - b).map((i) => choice.options[i]!);
          if (custom) picked.push(custom);
          done(picked.length ? picked.join(", ") : t("ui.choice.noneSelected"));
        } else done(custom || t("ui.choice.empty"));
      };
      // 移动焦点(函数式更新,正确处理连续按键);落到"自己输入"行则置空,准备直接输入(灰色提示态)。
      const moveBy = (d: number) => setChoiceIdx((i) => { const ni = Math.max(0, Math.min(allOpts.length - 1, i + d)); if (ni === fillIdx) setAskInput(""); return ni; });
      const jumpTo = (ni: number) => { setChoiceIdx(ni); if (ni === fillIdx) setAskInput(""); };
      // ESC 中断:把回合让给用户(先 resolve 避免 tool_call 悬空致 400,再打断)。
      if (key.escape) { done("[用户中断]"); controllerRef.current?.abort(); deps.scheduler?.pause(); return; }

      // 焦点在"自己输入"行:该行就是内联输入框——按键即编辑(数字/空格也算文本),回车提交,上下移动离开。
      if (choiceIdx === fillIdx) {
        if (key.return) { submitFill(); return; }
        if (key.upArrow) { moveBy(-1); return; }
        if (key.downArrow) { moveBy(1); return; }
        if (key.backspace || key.delete) { setAskInput((s) => s.slice(0, -1)); return; }
        if (ch && !key.ctrl && !key.meta) { setAskInput((s) => s + ch); return; }
        return;
      }
      // 数字键:跳到该项。单选直接触发;多选切换勾选(仅正常项);跳到"自己输入"行则置空待输入。
      if (ch && /[1-9]/.test(ch)) {
        const i = Number(ch) - 1;
        if (i < allOpts.length) {
          if (choice.multi && i < nOpt) { setChoiceIdx(i); toggle(i); }
          else if (!choice.multi) {
            if (i < nOpt) done(choice.options[i]!);
            else if (i === fillIdx) jumpTo(i);
            else discuss();
          } else jumpTo(i);
        }
        return;
      }
      if (key.upArrow) { moveBy(-1); return; }
      if (key.downArrow) { moveBy(1); return; }
      // 空格(多选):切换当前正常项的勾选。
      if (choice.multi && ch === " ") {
        if (choiceIdx < nOpt) toggle(choiceIdx);
        return;
      }
      if (key.return) {
        if (choiceIdx === discussIdx) discuss();
        else if (choiceIdx === doneRowIdx) submitMulti();      // 多选:在"完成"行回车 → 提交
        else if (choice.multi) toggle(choiceIdx);               // 多选:在正常项回车 → 勾选(不结束,可继续选)
        else done(choice.options[choiceIdx]!);                  // 单选:回车即选中
      }
      return;
    }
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
      if ((deps.scheduler?.cancelQueued() ?? 0) > 0 || queued.length > 0) {
        deps.drainSteering?.();
        setQueued([]);
        pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.steeringCancelled") });
        return;
      }
      controllerRef.current?.abort(); deps.scheduler?.pause();
      // 回填:输入框为空时,把刚中断的那条提交放回去,方便改了再发(不覆盖已打的新草稿)。
      if (!input.trim() && lastSubmitRef.current) {
        setField({ text: lastSubmitRef.current, cursor: lastSubmitRef.current.length });
        // 让紧接着的一次 ↓ 能直接清空(复用历史导航"浏览到末尾即回到空白"的既有逻辑),不用逐字删除。
        const h = history.current;
        if (h.length && h[h.length - 1] === lastSubmitRef.current) histIdx.current = h.length - 1;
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
        if (full) pushItem({ id: nextId(), kind: "notice", text: full });
      }
      setExpanded(next);
      pushItem({ id: nextId(), kind: "notice", text: next ? t("ui.notice.expandAll") : t("ui.notice.collapseAll") });
      return;
    }
    // Ctrl+B:把当前正在前台跑的调用(Bash/Agent)转成后台,主循环立刻恢复响应。
    // 跟 ESC 一样只在有回合在跑(busy)时才有意义;没有前台调用时 convertForegroundToBackground
    // 返回 0,静默不提示——不是"这个键没反应",是"确实没有能转的东西"。
    if (key.ctrl && ch === "b" && busy && deps.convertForegroundToBackground) {
      const n = deps.convertForegroundToBackground();
      if (n > 0) pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.convertedToBackground", n) });
      return;
    }
    // Ctrl+G:唤出/关闭对话导航面板。随时可用(busy 也能回看历史)。
    // 不用 Ctrl+J(虽 J for Jump 更直觉):Ink 的 parseKeypress 把 \x0a(LF)当 enter 而非 ctrl+j,
    // 真实终端里 Ctrl+J 发的就是 \x0a,会被当回车——无法区分。Ctrl+G 的 \x07 能正确解析为 ctrl+g。
    if (key.ctrl && ch === "g") {
      const userItems = items.filter((it): it is TranscriptItem => "kind" in it && it.kind === "user");
      if (userItems.length === 0) return; // 没有用户消息,不弹面板
      setJumpPick((p) => (p ? null : { idx: userItems.length - 1 })); // 默认定位到最近一条
      return;
    }
    // 回看模式:Esc 退出回到当前 transcript;其他键一律吞掉(只读视图,不响应输入)。
    if (reviewMode) {
      if (key.escape) setReviewMode(null);
      return;
    }
    // 对话导航面板:↑↓ 浏览、Enter 跳转(回看那轮对话)、Esc 关闭。
    if (jumpPick) {
      const userItems = items.filter((it): it is TranscriptItem => "kind" in it && it.kind === "user");
      const n = userItems.length;
      if (n === 0) { setJumpPick(null); return; }
      if (key.escape) { setJumpPick(null); return; }
      if (key.upArrow) { setJumpPick((p) => p && { idx: Math.max(0, p.idx - 1) }); return; }
      if (key.downArrow) { setJumpPick((p) => p && { idx: Math.min(n - 1, p.idx + 1) }); return; }
      if (key.return) {
        // 选中第 idx 条用户消息,把它到下一条用户消息(或末尾)之间的 transcript 条目切到回看视图(只读)。
        // 不 push 进 items(那会污染 scrollback 且无法撤销),而是临时切到只读视图,Esc 退出回到当前 transcript。
        const target = userItems[jumpPick.idx]!;
        const startAt = items.indexOf(target);
        const nextUser = userItems[jumpPick.idx + 1];
        const endAt = nextUser ? items.indexOf(nextUser) : items.length;
        const slice = items.slice(startAt, endAt).filter((it): it is TranscriptItem => "kind" in it);
        setJumpPick(null);
        setReviewMode(slice);
        return;
      }
      return;
    }
    if (busy) {
      // 运行中:支持排队输入(steering)。回车排队,下一个工具轮边界(不用等整个回合跑完)就会被注入。
      if (key.return) {
        const v = field.text.trim();
        if (v) {
          const ev = expandPastes(v);
          if (typeof ev === "string" && ACCOUNT_ADD.test(ev)) { void onSubmit(v); return; }
          if (deps.scheduler) {
            deps.scheduler.submit(ev);
            pushItem({ id: nextId(), kind: "user", text: pastePreview(v) });
            pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.inputAdded") });
          } else {
            const s = typeof ev === "string" ? ev : JSON.stringify(ev);
            setQueued((q) => [...q, s]);
            deps.queueSteering?.(s);
            pushItem({ id: nextId(), kind: "notice", text: t("ui.notice.queued", v.slice(0, 50)) });
          }
        }
        setField({ text: "", cursor: 0 });
        return;
      }
      if (key.backspace || key.delete) {
        setField((f) => (f.cursor > 0 ? { text: f.text.slice(0, f.cursor - 1) + f.text.slice(f.cursor), cursor: f.cursor - 1 } : f));
        return;
      }
      if (ch && !key.ctrl && !key.meta) {
        setField((f) => ({ text: f.text.slice(0, f.cursor) + ch + f.text.slice(f.cursor), cursor: f.cursor + ch.length }));
      }
      return;
    }
    const recall = (v: string) => setField({ text: v, cursor: v.length });
    if (key.upArrow) {
      const h = history.current;
      if (h.length) {
        histIdx.current = histIdx.current < 0 ? h.length - 1 : Math.max(0, histIdx.current - 1);
        recall(h[histIdx.current] ?? "");
      }
      return;
    }
    if (key.downArrow) {
      const h = history.current;
      if (histIdx.current >= 0) {
        histIdx.current++;
        if (histIdx.current >= h.length) { histIdx.current = -1; recall(""); }
        else recall(h[histIdx.current] ?? "");
      }
      return;
    }
    if (key.return) { void onSubmit(input); return; }
    if (key.leftArrow) { setField((f) => ({ ...f, cursor: Math.max(0, f.cursor - 1) })); return; }
    if (key.rightArrow) { setField((f) => ({ ...f, cursor: Math.min(f.text.length, f.cursor + 1) })); return; }
    if (key.ctrl && ch === "a") { setField((f) => ({ ...f, cursor: 0 })); return; } // 行首
    if (key.ctrl && ch === "e") { setField((f) => ({ ...f, cursor: f.text.length })); return; } // 行尾
    if (key.ctrl && ch === "u") { setField((f) => ({ text: f.text.slice(f.cursor), cursor: 0 })); return; } // 删到行首
    if (key.ctrl && ch === "k") { setField((f) => ({ ...f, text: f.text.slice(0, f.cursor) })); return; } // 删到行尾
    if (key.ctrl && ch === "d") { if (field.text === "") { exit(); } return; } // 空行 Ctrl-D 退出
    if (key.ctrl && ch === "w") { // 删前一个词
      setField((f) => {
        const m = f.text.slice(0, f.cursor).match(/\s*\S+\s*$/);
        const cut = m ? m[0].length : f.cursor;
        return { text: f.text.slice(0, f.cursor - cut) + f.text.slice(f.cursor), cursor: f.cursor - cut };
      });
      return;
    }
    if (key.backspace) { // 删光标前一字符
      setField((f) => (f.cursor > 0 ? { text: f.text.slice(0, f.cursor - 1) + f.text.slice(f.cursor), cursor: f.cursor - 1 } : f));
      return;
    }
    if (key.delete) { setField((f) => ({ ...f, text: f.text.slice(0, f.cursor) + f.text.slice(f.cursor + 1) })); return; } // 删光标处
    if (key.tab) {
      // 斜杠命令补全:输入以 / 开头且尚无空格时,Tab 补到唯一匹配(+空格)或公共前缀。
      // 候选 = 内置命令 + 可 /调用的 skill slug。
      if (field.text.startsWith("/") && !field.text.includes(" ")) {
        const cmdMatches = SLASH_COMMANDS.filter((cmd) => ("/" + cmd).startsWith(field.text)).map((cmd) => "/" + cmd);
        const skillMatches = (deps.listInvocableSkills?.() ?? [])
          .filter((s) => slashMatches(s.slug, field.text))
          .map((s) => "/" + s.slug);
        const matches = [...cmdMatches, ...skillMatches];
        if (matches.length === 1) {
          const done = matches[0]! + " ";
          setField({ text: done, cursor: done.length });
        } else if (matches.length > 1) {
          const cp = commonPrefix(matches);
          if (cp.length > field.text.length) setField({ text: cp, cursor: cp.length });
        }
        return;
      }
      // @文件补全:把光标前的 @前缀 补成第一个匹配
      setField((f) => {
        const m = f.text.slice(0, f.cursor).match(/@(\S*)$/);
        const matches = m && deps.completeFiles ? deps.completeFiles(m[1] ?? "") : [];
        if (!m || !matches.length) return f;
        const atStart = f.cursor - m[0].length;
        const completion = "@" + matches[0] + " ";
        return { text: f.text.slice(0, atStart) + completion + f.text.slice(f.cursor), cursor: atStart + completion.length };
      });
      return;
    }
    if (ch && !key.ctrl && !key.meta) {
      setField((f) => ({ text: f.text.slice(0, f.cursor) + ch + f.text.slice(f.cursor), cursor: f.cursor + ch.length }));
    }
  });

  // 粘贴:bracketed paste 下整段作一个字符串进来(不经 useInput),原样追加进输入框、不自动提交。
  usePaste((text) => {
    deps.tabAttention?.clear();
    if (approval || keyPrompt || accountProgress || modelPick || accountPick || providerPick || gwModelPick) return;
    if (choice) { if (choiceIdx === choice.options.length + (choice.multi ? 1 : 0)) setAskInput((s) => s + text); return; } // 焦点在"自己输入"行才接受粘贴
    if (ask) { setAskInput((s) => s + text); return; }
    if (agentTasksOpen) return;
    // macOS 空粘贴:剪贴板里有图片(终端发空 bracketed paste 序列)。检测到后读取 PNG → base64 → 存占位符。
    if (process.platform === "darwin" && text.length === 0) {
      void getImageFromClipboard().then(img => {
        if (!img) return; // 剪贴板无图片,空粘贴忽略
        const id = ++pasteSeqRef.current;
        const ph = `[图片#${id}]`;
        const imgPart: ContentPart = { type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } };
        pasteRef.current.set(ph, [imgPart]);
        setField((f) => ({ text: f.text.slice(0, f.cursor) + ph + f.text.slice(f.cursor), cursor: f.cursor + ph.length }));
      });
      return;
    }
    // 把图片文件拖进终端窗口(或某些粘贴方式):终端常把这类拖拽/粘贴转成"插入这个文件的绝对
    // 路径"这种纯文本 paste 事件,不走上面那条 macOS 剪贴板图片的空粘贴分支。整段路径原样当文本
    // 内联的话,一来没意义(模型看到的只是一串路径字符串,不是图片内容),二来这段路径以 "/" 开头,
    // 回车提交时会被 onSubmit 的斜杠命令判断误当成命令、报"未知命令"。这里识别"单行、去掉终端可能
    // 加的包裹引号后是一个绝对路径、扩展名像图片"的粘贴内容,当作图片处理(读文件→按 magic bytes
    // 确认真的是图片→转 base64 存进占位符,和剪贴板图片走同一套占位符机制);确认不是真图片或读取
    // 失败时,退回当作普通文本粘贴,不丢用户粘的内容。
    const trimmedForPath = text.trim().replace(/^['"]|['"]$/g, "");
    if (!trimmedForPath.includes("\n") && path.isAbsolute(trimmedForPath) && isImagePath(trimmedForPath)) {
      const pastedText = text;
      void (async () => {
        try {
          const buf = await fs.readFile(trimmedForPath);
          const mediaType = buf.length <= 5 * 1024 * 1024 ? detectImageFormat(buf) : null;
          if (mediaType) {
            const id = ++pasteSeqRef.current;
            const ph = `[图片#${id}]`;
            const imgPart: ContentPart = { type: "image_url", image_url: { url: `data:${mediaType};base64,${buf.toString("base64")}` } };
            pasteRef.current.set(ph, [imgPart]);
            setField((f) => ({ text: f.text.slice(0, f.cursor) + ph + f.text.slice(f.cursor), cursor: f.cursor + ph.length }));
            return;
          }
        } catch { /* 读不了 -> 退回当文本插入 */ }
        setField((f) => ({ text: f.text.slice(0, f.cursor) + pastedText + f.text.slice(f.cursor), cursor: f.cursor + pastedText.length }));
      })();
      return;
    }
    // 规范化换行:\r\n(Windows)和裸 \r(部分终端/来源的粘贴内容用它当行分隔,不是 \r\n)统一转 \n——
    // 不转裸 \r 的话 split("\n") 永远只有 1 段,行数永远识别成 1;而且裸 \r 在终端里不换行只把光标
    // 拉回行首,渲染出来会变成后面的行盖掉前面的行,看着像"内容不全"。在这里(粘贴入口)转好,
    // 后面无论是直接内联、折叠成占位符,还是存进 pasteRef 供提交展开,用的都是干净的 \n。
    text = text.replace(/\r\n?/g, "\n");
    // 大段粘贴(>280 字符或 >6 行)折叠成占位符,全文存 pasteRef,提交时展开;小段照常内联。
    let ins = text;
    const withoutTrailingNl = text.replace(/\n+$/, ""); // 去末尾换行(避免多算一行);空串算 0 行。
    const lineCount = withoutTrailingNl ? withoutTrailingNl.split("\n").length : 0;
    if (text.length > 280 || lineCount > 6) {
      const id = ++pasteSeqRef.current;
      ins = t("ui.paste.placeholder", id, lineCount);
      pasteRef.current.set(ins, text);
    }
    // 运行中也允许粘贴(可随后回车排队 steering)。
    setField((f) => ({ text: f.text.slice(0, f.cursor) + ins + f.text.slice(f.cursor), cursor: f.cursor + ins.length }));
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

      {agentTasksOpen && deps.listAgentTasks && !approval && !ask && !choice && !resumePick && !accountPick && !skillPick && !modelPick && !providerPick && !gwModelPick && (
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
            ({elapsed}s{live.toolCount > 0 ? ` · ${t("ui.live.toolCount", live.toolCount)}` : ""}{queued.length ? ` · ${t("ui.live.queued", queued.length)}` : ""} · {t("ui.live.interrupt")})
          </Text>
        </Box>
      )}

      {approval && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("vermilion")} paddingX={1}>
          <Text color={c("vermilion")}>
            {t("ui.approval.title", approval.requests.length > 1 ? ` (${apIdx + 1}/${approval.requests.length})` : "")}
          </Text>
          <Text color={c("ink")}>{(approval.requests[apIdx]?.summary ?? "").slice(0, 600).replace(/^/gm, "  ")}</Text>
          {approval.requests[apIdx]?.dangerous ? (
            <Text color={c("dim")}>{t("ui.approval.sensitive")}</Text>
          ) : approval.requests[apIdx]?.noPersist ? (
            <Text color={c("dim")}>{t("ui.approval.noPersist")}</Text>
          ) : approval.requests[apIdx]?.sensitive ? (
            <Text color={c("dim")}>{t("ui.approval.sensitivePlain")}</Text>
          ) : (
            <Text color={c("dim")}>{t("ui.approval.normal")}</Text>
          )}
        </Box>
      )}

      {resumePick && (() => {
        const items = resumePick.items, n = items.length, WIN = 10;
        const start = Math.max(0, Math.min(resumePick.idx - Math.floor(WIN / 2), Math.max(0, n - WIN)));
        const shown = items.slice(start, start + WIN);
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
            <Text color={c("jade")}>{t("ui.resume.title", n)}</Text>
            {start > 0 ? <Text color={c("dim")}>{t("ui.resume.more", start)}</Text> : null}
            {shown.map((it, j) => {
              const i = start + j;
              const focused = i === resumePick.idx;
              return (
                <Text key={it.id} color={focused ? c("jade") : c("ink")}>
                  {focused ? "❯ " : "  "}{it.label}
                </Text>
              );
            })}
            {start + WIN < n ? <Text color={c("dim")}>{t("ui.resume.moreBelow", n - start - WIN)}</Text> : null}
          </Box>
        );
      })()}

      {accountPick && (() => {
        const accts = accountPick.items;
        const rows = accountPick.mode === "switch"
          ? [...accts.map((a) => `${a.active ? "● " : "○ "}${a.name}   ${a.detail}`), t("ui.account.addNew"), t("ui.account.deleteEntry")]
          : accts.map((a) => `${a.name}   ${a.detail}`);
        const title = accountPick.mode === "switch" ? t("ui.account.switchTitle") : t("ui.account.deleteTitle");
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
            <Text color={c("jade")}>{title}</Text>
            {rows.map((label, i) => {
              const focused = i === accountPick.idx;
              return (
                <Text key={i} color={focused ? c("jade") : c("ink")}>
                  {focused ? "❯ " : "  "}{label}
                </Text>
              );
            })}
          </Box>
        );
      })()}

      {skillPick && (() => {
        const all = skillPick.items;
        const nBundled = all.filter(isBundledSkill).length;
        const nThird = all.length - nBundled;
        const nOn = all.filter((s) => s.on).length;
        const visible = skillPick.showBundled ? all : all.filter((s) => !isBundledSkill(s));
        const rows = visible.map((s) => `${s.on ? "● on " : "○ off"}  ${s.name}  ·  ${s.source}  ·  ${s.detail.slice(0, 40)}`);
        // 窗口滚动:skill 过多时只显示可见窗口,选中的始终在屏幕内
        const WIN = Math.max(5, Math.min(visible.length, (process.stdout.rows ?? 40) - 15));
        const start = rows.length <= WIN ? 0 : Math.max(0, Math.min(skillPick.idx - Math.floor(WIN / 2), Math.max(0, rows.length - WIN)));
        const shown = rows.slice(start, start + WIN);
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
            <Text color={c("jade")}>{t("ui.skill.header", nBundled, nThird, nOn, skillPick.showBundled ? t("ui.skill.showAll") : t("ui.skill.showThird"))}</Text>
            {rows.length === 0
              ? <Text color={c("dim")}>{t("ui.skill.empty", skillPick.showBundled ? "" : t("ui.skill.thirdWord"))}</Text>
              : <>
                  {start > 0 ? <Text color={c("dim")}>{t("ui.resume.more", start)}</Text> : null}
                  {shown.map((label, j) => {
                    const i = start + j;
                    return (
                      <Text key={i} color={i === skillPick.idx ? c("jade") : c("ink")}>{i === skillPick.idx ? "❯ " : "  "}{label}</Text>
                    );
                  })}
                  {start + WIN < rows.length ? <Text color={c("dim")}>{t("ui.resume.moreBelow", rows.length - start - WIN)}</Text> : null}
                </>
            }
            <Text color={c("dim")}>{t("ui.skill.help1")}</Text>
            <Text color={c("dim")}>{t("ui.skill.help2")}</Text>
          </Box>
        );
      })()}

      {modelPick && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
          <Text color={c("jade")}>{t("ui.model.pickerTitle")}</Text>
          {modelPick.source !== "account" && <Text color={c("dim")}>{t(`ui.model.${modelPick.source}`)}</Text>}
          {modelPick.source !== "loading" && !modelPick.items.length && <Text>{t("ui.model.none")}</Text>}
          <ModelRows labels={modelPick.items.map((m) => `${m.active ? "● " : "○ "}${m.model}`)} selected={modelPick.idx} bg={bg} />
        </Box>
      )}

      {jumpPick && (() => {
        const userItems = items.filter((it): it is TranscriptItem => "kind" in it && it.kind === "user");
        const n = userItems.length;
        if (n === 0) return null;
        const rows = userItems.map((it, i) => {
          const label = (it.kind === "user" ? it.text : "").replace(/\n/g, " ").trim().slice(0, 60);
          return `${i + 1}. ${label || "(空)"}`;
        });
        // 窗口滚动:条目多时只显示可见窗口,选中项始终在屏内(复用 skillPick 的窗口逻辑)。
        const WIN = Math.max(5, Math.min(n, (process.stdout.rows ?? 40) - 8));
        const start = n <= WIN ? 0 : Math.max(0, Math.min(jumpPick.idx - Math.floor(WIN / 2), Math.max(0, n - WIN)));
        const shown = rows.slice(start, start + WIN);
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("gold")} paddingX={1}>
            <Text color={c("gold")}>对话导航(共 {n} 条用户消息)· ↑↓ 选择 · ⏎ 跳转 · Esc 关闭</Text>
            {start > 0 ? <Text color={c("dim")}>  ↑ {start} 条更早</Text> : null}
            {shown.map((label, j) => {
              const i = start + j;
              return (
                <Text key={i} color={i === jumpPick.idx ? c("gold") : c("ink")}>
                  {i === jumpPick.idx ? "❯ " : "  "}{label}
                </Text>
              );
            })}
            {start + WIN < n ? <Text color={c("dim")}>  ↓ {n - start - WIN} 条更晚</Text> : null}
          </Box>
        );
      })()}

      {providerPick && (() => {
        const rows = providerPick.items.map((p) => p.label);
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
            <Text color={c("jade")}>{t("ui.account.providerPickerTitle")}</Text>
            {rows.map((label, i) => {
              const focused = i === providerPick.idx;
              return (
                <Text key={i} color={focused ? c("jade") : c("ink")}>
                  {focused ? "❯ " : "  "}{label}
                </Text>
              );
            })}
          </Box>
        );
      })()}

      {gwModelPick && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
          <Text color={c("jade")}>{t("ui.account.gatewayModelTitle")}</Text>
          <ModelRows labels={gwModelPick.items.map((m, i) => `${i + 1}. ${m}`)} selected={gwModelPick.idx} bg={bg} />
        </Box>
      )}

      {choice && (() => {
        const nOpt = choice.options.length;
        const extras = choice.multi ? [CHOICE_DONE, CHOICE_FILL, CHOICE_DISCUSS] : [CHOICE_FILL, CHOICE_DISCUSS];
        const nExtra = extras.length;
        const fillIdx = nOpt + (choice.multi ? 1 : 0);
        // 窗口滚动:仅选项部分,extras 始终在底部独立显示,保底 5 行;带说明的选项占 2 行
        const rowsPer = choice.details.some(Boolean) ? 2 : 1;
        const WIN = Math.max(5, Math.min(nOpt, Math.floor(((process.stdout.rows ?? 40) - 15 - nExtra) / rowsPer)));
        const start = nOpt <= WIN ? 0 : Math.max(0, Math.min(
          (choiceIdx < nOpt ? choiceIdx : nOpt - 1) - Math.floor(WIN / 2),
          nOpt - WIN
        ));
        const shownOpts = choice.options.slice(start, start + WIN);
        return (
          <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
            {choice.header || choice.progress ? (
              <Text color={c("dim")}>{[choice.header, choice.progress].filter(Boolean).join(" · ")}</Text>
            ) : null}
            <Text color={c("jade")}>{choice.question}</Text>
            {start > 0 ? <Text color={c("dim")}>{t("ui.resume.more", start)}</Text> : null}
            {shownOpts.map((o, j) => {
              const i = start + j;
              const focused = i === choiceIdx;
              const box = choice.multi ? (choiceChecked.has(i) ? "[x] " : "[ ] ") : "";
              const detail = choice.details[i];
              return (
                <Box key={i} flexDirection="column">
                  <Text color={focused ? c("jade") : c("ink")}>
                    {focused ? "❯ " : "  "}{i + 1}. {box}{stripEnum(o)}
                  </Text>
                  {detail ? <Text color={c("dim")}>{"     "}{truncateWidth(detail, Math.max(10, (process.stdout.columns ?? 80) - 12))}</Text> : null}
                </Box>
              );
            })}
            {start + WIN < nOpt ? <Text color={c("dim")}>{t("ui.resume.moreBelow", nOpt - start - WIN)}</Text> : null}
            {extras.map((o, j) => {
              const i = nOpt + j;
              const focused = i === choiceIdx;
              if (i === fillIdx) {
                return (
                  <Text key={i} color={focused ? c("jade") : c("dim")}>
                    {focused ? "❯ " : "  "}{i + 1}. {focused
                      ? (askInput ? <Text color={c("ink")}>{askInput}</Text> : <Text color={c("dim")}>{t("ui.choice.fillActive")}</Text>)
                      : <Text color={c("dim")}>{t("ui.choice.fill")}</Text>}
                    {focused ? <Text color={c("jade")}>▎</Text> : null}
                  </Text>
                );
              }
              return (
                <Text key={i} color={focused ? c("jade") : c("ink")}>
                  {focused ? "❯ " : "  "}{i + 1}. {o}
                </Text>
              );
            })}
            <Text color={c("dim")}>
              {choiceIdx === fillIdx
                ? t("ui.choice.hintFill")
                : choice.multi ? t("ui.choice.hintMulti") : t("ui.choice.hintSingle")}
            </Text>
            {choiceWarn ? <Text color={c("vermilion")}>{t("ui.choice.warn")}</Text> : null}
          </Box>
        );
      })()}

      {keyPrompt && (
        <Box marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
          <InputStep bg={bg} title={keyPrompt.title} secret
            onSubmit={(value) => { keyPrompt.resolve(value); setKeyPrompt(null); }}
            onCancel={() => { keyPrompt.resolve(""); setKeyPrompt(null); }} />
        </Box>
      )}
      {ask && !keyPrompt && (
        <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
          <Text color={c("jade")}>{ask.question}</Text>
          <Text color={c("ink")}>› {askInput}<Text color={c("jade")}>▎</Text></Text>
        </Box>
      )}

      {accountProgress && <Text color={c("dim")}>{t(`ui.account.${accountProgress}`)}</Text>}
      {!agentTasksOpen && !approval && !ask && !choice && !resumePick && !accountPick && !skillPick && !modelPick && !providerPick && !gwModelPick && !keyPrompt && !accountProgress && (
        <Box flexDirection="column" marginTop={1}>
          {/* 输入行加圆角边框,交互时清晰可辨(活跃=青玉,运行中=暗);补全/提示行在框外。 */}
          <Box borderStyle="round" borderColor={busy ? c("dim") : c("jade")} paddingX={1}>
            <Text>
              <Text color={busy ? c("dim") : c("jade")}>{busy ? "⏎ " : "› "}</Text>
              {displayedInput.slice(0, cursor)}
              <Text color={c("jade")}>▎</Text>
              {displayedInput.slice(cursor)}
            </Text>
          </Box>
          {input.startsWith("/") && !input.includes(" ") ? (() => {
            // 命令面板(参考):竖排,左命令右简介,列对齐;过多则截断并提示继续输入筛选。
            // 候选 = 内置命令 + 可 /调用的 skill(内置命令在前,skill 在后)。
            const cmdMatched = COMMAND_META.filter((name) => ("/" + name).startsWith(input));
            const skillMatched = (deps.listInvocableSkills?.() ?? [])
              .filter((s) => slashMatches(s.slug, input))
              .map((s) => ({ name: s.slug, desc: s.description }));
            const matched = cmdMatched.length + skillMatched.length;
            if (matched === 0) return <Text color={c("dim")}>{t("ui.cmd.noMatch")}</Text>;
            const cmdShown = cmdMatched.slice(0, MAX_SLASH_MENU);
            const skillShown = skillMatched.slice(0, Math.max(0, MAX_SLASH_MENU - cmdShown.length));
            const allShown = [...cmdShown.map((n) => ({ name: n, desc: t("cmd." + n) })), ...skillShown];
            const w = Math.max(...allShown.map((x) => x.name.length)) + 3; // "/name" 列宽(含 / 与右侧间距)
            return (
              <Box flexDirection="column">
                {allShown.map((x) => (
                  <Text key={x.name}>
                    {"  "}
                    <Text color={c("jade")}>{("/" + x.name).padEnd(w)}</Text>
                    <Text color={c("dim")}>{x.desc}</Text>
                  </Text>
                ))}
                {matched > allShown.length ? (
                  <Text color={c("dim")}>{t("ui.cmd.more", matched - allShown.length)}</Text>
                ) : null}
              </Box>
            );
          })() : null}
          {(() => {
            const m = displayedInput.slice(0, cursor).match(/@(\S*)$/);
            const matches = m && deps.completeFiles ? deps.completeFiles(m[1] ?? "") : [];
            return matches.length ? (
              <Text color={c("dim")}>{"  "}{matches.slice(0, 6).join("  ")}  <Text color={c("jade")}>{t("ui.complete.tab")}</Text></Text>
            ) : null;
          })()}
          {/* 底部提示(CC 风格,克制的暗色一行,无 emoji):Ctrl+C 武装态优先;运行中=可排队;空闲=轮换一条 tip。 */}
          <Text color={exitArmed ? c("gold") : c("dim")}>
            {"  "}
            {exitArmed
              ? t("ui.hint.ctrlcExit")
              : busy
                ? t("ui.hint.running")
                : input
                  ? ""
                  : tips()[Math.floor(tick / 110) % tips().length]}
          </Text>
        </Box>
      )}

      {modeHint && !approval && !ask && !choice && !resumePick && !accountPick && !skillPick && !modelPick && !providerPick && !gwModelPick ? (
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

function ModelRows({ labels, selected, bg }: { labels: string[]; selected: number; bg: AppDeps["welcome"]["bg"] }) {
  const visible = Math.max(4, Math.min(15, (process.stdout.rows ?? 40) - 12));
  const start = Math.max(0, Math.min(selected - Math.floor(visible / 2), labels.length - visible));
  const end = Math.min(labels.length, start + visible);
  return (
    <>
      {start > 0 && <Text color={semHex("dim", bg)}>{t("ui.resume.more", start)}</Text>}
      {labels.slice(start, end).map((label, i) => {
        const focused = start + i === selected;
        return <Text key={start + i} color={semHex(focused ? "jade" : "ink", bg)}>{focused ? "❯ " : "  "}{label}</Text>;
      })}
      {end < labels.length && <Text color={semHex("dim", bg)}>{t("ui.resume.moreBelow", labels.length - end)}</Text>}
    </>
  );
}

// ctrl+o 开启时,取最近一条"可展开项"的完整内容(已打印的无法原地改,故追加显示)。
function lastExpandableFull(items: ({ id: number; kind: "welcome" } | TranscriptItem)[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "tool" && it.output && it.output.length) return `⎿ ${it.label}\n${it.output.join("\n")}`;
    if (it.kind === "reasoning") return `${t("ui.reasoning.label")}\n${it.text}`;
    if (it.kind === "diff") {
      const body = it.rows?.length ? it.rows.join("\n") : [...it.removed.map((l) => "- " + l), ...it.added.map((l) => "+ " + l)].join("\n");
      return `● ${t("ui.row.edit")} ${it.path}\n${body}`;
    }
  }
  return null;
}

const TODO_ICON = { pending: "☐", in_progress: "▶", completed: "☑" } as const;
const hl = (line: string, lang: string): string => {
  if (!lang) return line;
  try { return highlight(line, { language: lang, ignoreIllegals: true }); } catch { return line; }
};

function Row({ item, c, expanded }: { item: TranscriptItem; c: (s: Parameters<typeof semHex>[0]) => string; expanded?: boolean }) {
  if (item.kind === "user") {
    // 整行贯通底色区分用户输入与 AI 回复(width 100% 铺满整行);左缩进 2 格,不再用竖条标记。
    const lines = item.text.split("\n");
    return (
      <Box flexDirection="column" marginTop={1} width="100%">
        {lines.map((ln, i) => (
          <Box key={i} width="100%" backgroundColor={c("panel")}>
            <Text color={c("ink")}>{"  "}{ln || " "}</Text>
          </Box>
        ))}
      </Box>
    );
  }
  if (item.kind === "assistant") {
    return (
      <Box marginTop={1}>
        <Text>{renderMarkdown(item.text)}</Text>
      </Box>
    );
  }
  if (item.kind === "reasoning") {
    // 思考块(暗色,复刻 CC):默认截断到末 REASONING_CAP 行,ctrl+o/--verbose 全量。
    const lines = item.text.split("\n").filter((l) => l.trim());
    const cut = expanded ? 0 : Math.max(0, lines.length - REASONING_CAP);
    const shown = expanded ? lines : lines.slice(-REASONING_CAP);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("dim")}>{t("ui.reasoning.label")}{cut > 0 ? t("ui.reasoning.more", lines.length) : ""}</Text>
        {shown.map((l, i) => <Text key={i} color={c("dim")}>  {l}</Text>)}
      </Box>
    );
  }
  if (item.kind === "todo") {
    // 复选框清单(复刻 CC):完成项划淡,进行中高亮。
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("jade")}>{t("ui.row.todoTitle")}</Text>
        {item.items.map((t, i) => (
          <Text
            key={i}
            color={t.status === "completed" ? c("dim") : t.status === "in_progress" ? c("gold") : c("ink")}
            strikethrough={t.status === "completed"}
          >
            {"  "}{TODO_ICON[t.status]} {t.content}
          </Text>
        ))}
      </Box>
    );
  }
  if (item.kind === "tool") {
    // ● 意图 + 小结;⎿ 子块展示真实输出。echo 工具(Bash/grep…)默认显;其余默认折叠,ctrl+o 展开。
    const out = item.output ?? [];
    const showOut = (item.echo || expanded) && out.length > 0;
    const collapsedHint = !showOut && out.length > 0; // 有内容但默认未展开
    const { shown, hidden } = clampLines(out, expanded ? Infinity : TOOL_OUT_CAP);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text color={item.ok ? c("jade") : c("vermilion")}>● </Text>
          <Text color={c("ink")}>{item.label}</Text>
          {item.detail ? <Text color={item.ok ? c("dim") : c("vermilion")}>  {item.detail}</Text> : null}
          {collapsedHint ? <Text color={c("dim")}>  {t("ui.row.expandHint")}</Text> : null}
        </Box>
        {expanded && item.rawArgs ? <Text color={c("dim")}>  ⎿ {t("ui.row.args")} {item.rawArgs}</Text> : null}
        {showOut ? shown.map((l, i) => (
          <Text key={i} color={c("dim")}>  {i === 0 ? "⎿ " : "  "}{l}</Text>
        )) : null}
        {showOut && hidden > 0 ? <Text color={c("dim")}>  {t("ui.row.moreLines", hidden)}</Text> : null}
      </Box>
    );
  }
  if (item.kind === "diff") {
    // 优先用工具给的 ```diff 行(带行号+上下文);上下文空格前缀=暗色,- 红 + 绿,正文语法高亮。
    if (item.rows && item.rows.length) {
      const { shown, hidden } = clampLines(item.rows, expanded ? Infinity : 40);
      const col = (sign: string) => (sign === "+" ? c("jade") : sign === "-" ? c("vermilion") : c("dim"));
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text color={c("jade")}>
            ● {t("ui.row.edit")} {item.path} <Text color={c("dim")}>(-{item.removed.length} +{item.added.length})</Text>
          </Text>
          {shown.map((r, i) => {
            const sign = r[0] ?? " ";
            return (
              <Text key={i}>
                <Text color={col(sign)}>{"  "}{sign}</Text>
                <Text>{hl(r.slice(1), item.lang)}</Text>
              </Text>
            );
          })}
          {hidden > 0 ? <Text color={c("dim")}>{"  "}{t("ui.row.moreLines", hidden)}</Text> : null}
        </Box>
      );
    }
    // 退回:无 ```diff 块时用 old/new 构造(行号可选)。
    const cap = expanded ? Infinity : 40;
    const start = item.startLine ?? 0;
    const rows: Array<["-" | "+", string, number]> = [
      ...item.removed.map((l, i) => ["-", l, start + i] as ["-" | "+", string, number]),
      ...item.added.map((l, i) => ["+", l, start + i] as ["-" | "+", string, number]),
    ];
    const { shown, hidden } = clampLines(rows, cap);
    const num = (n: number) => (start ? String(n).padStart(4) + " " : "");
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("jade")}>
          ● {t("ui.row.edit")} {item.path} <Text color={c("dim")}>(-{item.removed.length} +{item.added.length})</Text>
        </Text>
        {shown.map(([sign, l, n], i) => (
          <Text key={i} color={sign === "+" ? c("jade") : c("vermilion")}>
            {"  "}{sign} <Text color={c("dim")}>{num(n)}</Text>{hl(l, item.lang)}
          </Text>
        ))}
        {hidden > 0 ? <Text color={c("dim")}>{"  "}{t("ui.row.moreLines", hidden)}</Text> : null}
      </Box>
    );
  }
  return (
    <Box marginTop={1}>
      <Text color={c("dim")}>{item.text}</Text>
    </Box>
  );
}

function StatusBar({
  status,
  c,
  bgShells,
}: {
  status: StatusInfo;
  c: (s: Parameters<typeof semHex>[0]) => string;
  bgShells?: number;
}) {
  const pct = (status.cacheHitRatio * 100).toFixed(0);
  const fmt = (n: number) => (n < 1000 ? String(n) : (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k");
  return (
    <Box marginTop={1}>
      <Text color={c("dim")}>
        {/* 耗时只在上方 live 行显示一次,这里不再重复 */}
        {status.longTask ? <Text color={c("gold")}>{t("ui.status.longTask")}</Text> : ""}
        {status.yolo ? <Text color={c("vermilion")}>{t("ui.status.yolo")} </Text> : ""}
        {/* 模式只在非默认时标出:normal 是默认态,展示它只会让人困惑 */}
        {bgShells && bgShells > 0 ? <Text color={c("gold")}>⎈ {bgShells} shell{bgShells > 1 ? "s" : ""} · </Text> : ""}
        {status.accountName ? <Text color={c("jade")}>{status.accountName}/</Text> : null}
        {status.model} · {t("ui.status.input")} {fmt(status.promptTokens)} · {t("ui.status.output")} {fmt(status.completionTokens)} · {t("ui.status.cacheHit")} {pct}%{status.costCNY ? ` · ￥${status.costCNY.toFixed(status.costCNY < 1 ? 3 : 2)}` : ""} · {t("ui.status.context")} {fmt(status.contextUsed)}/{fmt(status.contextWindow)}
        {status.branch ? ` · ⎇ ${status.branch}` : ""}
        {status.version ? ` · v${status.version}` : ""}
        {status.sessionId ? ` · ${status.sessionId}` : ""}
      </Text>
    </Box>
  );
}
