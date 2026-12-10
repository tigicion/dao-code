import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { t } from "../../i18n/i18n.js";
import type { TurnEvents } from "../render.js";
import { truncateWidth } from "../width.js";
import { parseTodoResult } from "./format.js";
import type { LiveState, TranscriptItem } from "./types.js";

// 回合流式事件 → live 动态区与 transcript 条目(用户回合与调度器回合共用)。

// 这些工具的结果正文值得在 ⎿ 子块里展示(参考:Bash/Grep 显输出,Read 只显计数)。
const ECHO_OUTPUT = new Set(["Bash", "JobOutput", "Grep", "WebSearch", "WebFetch"]);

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
  return rawActivityLabel(name, argsJson).trim(); // 无参数时不留尾随空格(如「读取 」)
}

function rawActivityLabel(name: string, argsJson: string): string {
  let a: Record<string, unknown> = {};
  try { a = JSON.parse(argsJson) as Record<string, unknown>; } catch {}
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const q = (v: unknown) => JSON.stringify(s(v));
  switch (name) {
    case "Read": return `${toolVerb(name)} ${s(a.file_path)}${a.offset ? ` :${a.offset}` : ""}`;
    case "Grep": return `${toolVerb(name)} ${q(a.pattern)}${a.glob ? ` (${s(a.glob)})` : ""}`;
    case "Glob": return `${toolVerb(name)} ${s(a.pattern)}`;
    case "Bash": { // 首个非空行 + 余下行数;截断必带 …,避免 `rm -rf <半截路径>` 这种误导性标签
      const cmd = s(a.command).split("\n").map((l) => l.trim()).filter(Boolean);
      return `$ ${truncateWidth(cmd[0] ?? "", 120)}${cmd.length > 1 ? t("ui.tool.cmdMoreLines", cmd.length - 1) : ""}`;
    }
    case "JobOutput": return t("ui.tool.execPoll");
    case "JobStop": return t("ui.tool.execKill");
    case "Write": return `${toolVerb(name)} ${s(a.file_path)}`;
    case "Edit": return `${toolVerb(name)} ${s(a.file_path)}`;
    case "MultiEdit": return `${toolVerb(name)} ${s(a.file_path)}${Array.isArray(a.edits) ? t("ui.tool.editGroups", a.edits.length) : ""}`;
    case "WebSearch": return `${toolVerb(name)} ${q(a.query)}`;
    case "WebFetch": return `${toolVerb(name)} ${s(a.url)}`;
    case "TodoWrite": return t("ui.tool.todoWrite");
    case "AskUserQuestion": return toolVerb(name);
    case "Agent": return Array.isArray(a.tasks) ? t("ui.tool.agentParallel", a.tasks.length) : t("ui.tool.agentOne", s(a.task).slice(0, 50));
    case "Skill": return `Skill(${s(a.name) || "?"})`; // 入参名(name/slug,插件技能为 plugin:slug)
    default: return name;
  }
}

// exec_shell 结尾行:`[exit 0,运行 12s]`(旧格式 `[exit 0]`)。
const EXIT_ZERO = /^\[exit 0(?:,运行 (\d+)s)?\]$/;

// 结果只留一行小结(内容做轻;详细结果由模型的后续思考/动作体现)。报错显示首行。
// Bash 结果末尾恒定拼一行 [exit N](exec_shell.ts)。0 = 成功,没有信息量(没报错就是隐含成功了),
// 纯噪音;非零 exit(或 [已中断]/[超时,已终止])才有诊断价值,原样保留。只影响【展示】,
// 不动 events.toolResult 收到的原始 content——model 看到的 context 完整不受影响。
function stripExitZeroLine(content: string): { text: string; seconds?: number } {
  const lines = content.split("\n");
  const m = lines.at(-1)?.trim().match(EXIT_ZERO);
  if (!m) return { text: content };
  return { text: lines.slice(0, -1).join("\n"), seconds: m[1] ? Number(m[1]) : undefined };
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
    case "Bash": { // 成功:输出已在 ⎿ 子块里,不再重复末行,只在耗时 ≥1s 时给出耗时;非零 exit/中断照常显示末行
      const exit0 = stripExitZeroLine(content);
      if (exit0.text !== content) return exit0.seconds ? t("ui.detail.elapsed", exit0.seconds) : "";
      return lines.filter((l) => l.trim()).slice(-1)[0]?.slice(0, 100) ?? "";
    }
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

export interface TurnEventsCtx {
  reasoningRef: MutableRefObject<string>; // 本次模型响应累积的思考(同步提交,保证"思考在前、答案在后")
  setLive: Dispatch<SetStateAction<LiveState | null>>;
  pushItem: (it: TranscriptItem) => void;
  nextId: () => number;
  refreshStatus: () => void;
  pastePreview: (s: string) => string;
  setQueued: Dispatch<SetStateAction<string[]>>;
}

export function makeTurnEvents({ reasoningRef, setLive, pushItem, nextId, refreshStatus, pastePreview, setQueued }: TurnEventsCtx): TurnEvents {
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
          const a = JSON.parse(call.function.arguments) as { file_path?: string; old_string?: string; new_string?: string; edits?: Array<{ old_string: string; new_string: string }> };
          const path = String(a.file_path ?? "");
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
        const displayStr = name === "Bash" ? stripExitZeroLine(contentStr).text : contentStr;
        const output = displayStr.trim() ? displayStr.split("\n") : undefined;
        pushItem({
          id: nextId(), kind: "tool",
          label: activityLabel(name, call.function.arguments),
          detail: resultDetail(name, ok, contentStr), ok, output,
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
      refreshStatus();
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
