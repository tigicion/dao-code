import { z } from "zod";
import { defineTool } from "./types.js";
import { processManager } from "./process_manager.js";
import { hasSuspiciousUnicode } from "../permissions/sanitize.js";

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 3600000;
const DEFAULT_TIMEOUT_MS = 300000;
const POLL_INTERVAL_MS = 100;
const BATCH_WINDOW_MS = 200;

export const monitorTool = defineTool({
  name: "Monitor",
  description: "起一个后台监控:跑一段脚本/命令,把它的 stdout 按行实时推送成通知(200ms 内的多行会合并成一条,避免刷屏)," +
    "不用你反复调用什么工具去看它输出了没有——新内容自己会出现在对话里。适合'某条日志出现 ERROR 就告诉我'" +
    "'构建每完成一步就汇报'这类持续关注的场景;和 Bash 的 background 不一样——Bash 要你自己用 " +
    "JobOutput 主动去查,monitor 是它主动推给你。命令必须能自己退出(或用 persistent:true 让它跑满整个" +
    "会话,靠 JobStop 手动结束)——写 tail -f/while true 这类不会自己退出的命令时,搭配 persistent:true;" +
    "只想要'某个条件满足时通知我一次'这种场景,让命令在条件满足后自己 exit,别用不会退出的命令加超时硬等。" +
    "默认 5 分钟超时(未设 persistent 时),到点自动终止并结算;persistent:true 时不设超时,靠 JobStop 主动停。" +
    "灾难命令(如 rm -rf ~、curl|sh)仍需确认,和 Bash 同一套规则。",
  descriptionEn: "Starts a background monitor: runs a script/command and pushes its stdout as real-time notifications, one line per event (lines " +
    "within 200ms are batched into one to avoid flooding). No need to keep calling something to check for output — new content just shows up. Good " +
    "for 'tell me when an ERROR line appears' or 'report each build step' — unlike Bash's background mode where you have to actively poll via " +
    "JobOutput, monitor pushes to you instead. The command must exit on its own (or pass persistent:true to keep it running for the whole " +
    "session, stopped manually via JobStop) — for commands that never exit on their own (tail -f, while true), pair them with persistent:true; " +
    "for 'notify me once when condition X is met', make the command exit once the condition is met rather than using a non-exiting command plus a " +
    "hard timeout. Defaults to a 5-minute timeout when not persistent, auto-terminating and settling at that point; persistent:true means no " +
    "timeout, stop manually via JobStop. Catastrophic commands (e.g. rm -rf ~, curl|sh) still require confirmation, same rules as Bash.",
  capability: "exec",
  approval: "required",
  shouldDefer: true,
  checkPermissions: (argsJson) => {
    try {
      const parsed = JSON.parse(argsJson) as { command?: string };
      if (typeof parsed.command === "string" && hasSuspiciousUnicode(parsed.command)) return "ask";
    } catch { /* 参数未成形 */ }
    return null;
  },
  schema: z.object({
    command: z.string().min(1).describe("shell 命令/脚本;stdout 的每一行都是一个事件"),
    description: z.string().min(1).describe("监控内容的简短描述(出现在每条通知里)"),
    persistent: z.boolean().optional().describe("true=跑满整个会话不设超时,靠 JobStop 结束;默认 false"),
    timeout_ms: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional()
      .describe(`超时后自动终止(毫秒),默认 ${DEFAULT_TIMEOUT_MS};persistent:true 时忽略`),
  }),
  handler: async (args, ctx) => {
    const cwd = ctx.cwd ?? ctx.workspaceRoot;
    // Monitor 就是一个后台 Shell 作业:只有这一个 id,终态由 Shell 退出回执结算,JobStop 停的也是它。
    // 这里只订阅它的输出,按窗口批量推送为需要处理的消息。
    const id = processManager.start(args.command, cwd);
    const timeoutMs = args.persistent ? undefined : (args.timeout_ms ?? DEFAULT_TIMEOUT_MS);
    let offset = 0;
    let lineBuffer = "";
    let pending: string[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      flushTimer = undefined;
      // 不在当前会话时发不出去:保留这一批,下一拍重试。
      if (pending.length && processManager.message(id, pending.join("\n"))) pending = [];
    };
    const stop = () => {
      clearInterval(poller);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (flushTimer) clearTimeout(flushTimer);
    };
    // 超时由监控计时,到点请求 Shell 停止;不在 Shell 上另设超时。persistent 时不计时。
    const timeoutTimer = timeoutMs !== undefined
      ? setTimeout(() => { try { void processManager.kill(id, `监控超时(${timeoutMs}ms)已自动终止`); } catch { /* 已不在本会话 */ } }, timeoutMs)
      : undefined;
    const take = () => {
      const r = processManager.read(id, offset);
      offset = r.offset;
      if (!r.text) return;
      const parts = (lineBuffer + r.text).split("\n");
      lineBuffer = parts.pop() ?? ""; // 末尾不完整的一行留到下次拼接
      for (const line of parts) if (line.length > 0) pending.push(line);
    };
    const poller = setInterval(() => {
      // 切到别的会话时进程暂时不可见:跳过这一拍,切回来继续推送;进程被 reset 清掉才停止。
      try { take(); } catch { if (!processManager.exists(id)) stop(); else if (pending.length && !flushTimer) flushTimer = setTimeout(flush, BATCH_WINDOW_MS); return; }
      // 节流而非防抖:持续有输出时也每个窗口送达一次。
      if (pending.length && !flushTimer) flushTimer = setTimeout(flush, BATCH_WINDOW_MS);
    }, POLL_INTERVAL_MS);
    // 进程退出时,在终态通知之前同步送出剩余输出。
    processManager.beforeSettle(id, () => {
      stop();
      try { take(); } catch { /* 不在当前会话:剩余输出留在日志里 */ }
      if (lineBuffer.trim()) pending.push(lineBuffer);
      flush();
    });

    return `已在后台启动监控(id=${id}):${args.description}。命令输出会按行批量作为通知推送给你,不用轮询;` +
      `结束时会收到一次终态通知,想提前结束用 JobStop。`;
  },
});
