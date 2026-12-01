import { isPollingLoop, watchBackgroundCompletion } from "./wait_loop.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool } from "./types.js";
import { processManager } from "./process_manager.js";
import { spillOutput } from "./spill.js";
import { hasSuspiciousUnicode } from "../permissions/sanitize.js";
import { scrubbedEnv } from "./safe_env.js";
import { sandboxSpawn } from "./sandbox.js";
import type { ForegroundRegistry } from "../tui/foreground_registry.js";

interface ForegroundResult {
  stdout: string;
  stderr: string;
  code: number;
  aborted: boolean;
  elapsedMs: number;
  // true = 这不是命令真的跑完了,是用户按 Ctrl+B 转后台——handler 要用一条干净的"已转后台"
  // 文案直接返回,不走 exit code/运行时长那套前台专属的拼接逻辑。
  converted?: boolean;
}

const OUT_CAP = 10 * 1024 * 1024; // 内存中累积输出上限,超出截断(防 OOM)
function runForeground(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  disableSandbox?: boolean,
  headless?: boolean,
  registry?: ForegroundRegistry,
): Promise<ForegroundResult> {
  return new Promise((resolve) => {
    const startTime = Date.now();
    // 用 spawn + detached(进程组)+ 杀整组:exec/kill 只杀 shell,Linux 下子进程(如 sleep)会存活,
    // 导致 ESC 无法真正中断前台命令。杀进程组才能连同 shell 的所有孙进程一起结束。
    let aborted = false;
    let done = false;
    let stdout = "";
    let stderr = "";
    let capped = false;
    // S4 沙箱:启用则裹进 Seatbelt/bubblewrap(工作区可写、其余只读);未启用照常 shell 执行。
    const sb = sandboxSpawn(command, cwd, disableSandbox);
    if (sb && "error" in sb) { resolve({ stdout: "", stderr: `沙箱不可用:${sb.error}`, code: 1, aborted: false, elapsedMs: 0 }); return; }
    const child = sb
      ? spawn(sb.file, sb.args, { cwd, detached: true, env: scrubbedEnv() })
      : spawn(command, { cwd, shell: true, detached: true, env: scrubbedEnv() }); // S5.2 env 脱敏
    // headless 模式:启动后立即关闭 stdin,防止交互式命令(如 7z 不带 -p)卡在等待输入。
    // 不读 stdin 的命令不受影响;读 stdin 的命令收到 EOF 立即报错退出。
    if (headless) child.stdin?.end();
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch {}
      }
    };
    const append = (buf: Buffer, which: "o" | "e") => {
      if (capped) return;
      const s = buf.toString();
      if (which === "o") stdout += s; else stderr += s;
      if (stdout.length + stderr.length > OUT_CAP) { capped = true; killGroup("SIGTERM"); }
    };
    const onStdout = (d: Buffer) => append(d, "o");
    const onStderr = (d: Buffer) => append(d, "e");
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    function onAbort() { aborted = true; killGroup("SIGTERM"); }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
    // Ctrl+B 转后台:注册一个 id + 回调,回合发起方(App.tsx)按键时触发。
    const regId = randomUUID();
    const finish = (code: number) => {
      if (done) return;
      done = true;
      registry?.unregister(regId);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (capped) stderr += "\n[输出超过 10MB 上限被截断,请用更精确的命令或重定向到文件后再 grep/Read]";
      resolve({ stdout, stderr, code, aborted, elapsedMs: Date.now() - startTime });
    };
    // "close" 要等 stdio 流全部看到 EOF 才触发——如果命令拉起了一个没把 stdout/stderr 重定向
    // 走(继承了父进程管道)的后台服务(比如 init 脚本式的 `xxx start`),服务只要还活着就一直
    // 占着管道不放,"close" 就永远不会来,即便中断/SIGTERM 已经正确杀掉了能杀到的那部分进程组,
    // Promise 也会永久卡住。真实撞见过(terminal-bench mailman 任务,启动
    // postfix/mailman3 服务后 Bash 卡死超过1500秒,直到外层 harbor 硬超时才被杀)。
    // 用 Node 实测验证过:同一个子进程,"exit"(进程自己退出)几乎立刻触发,"close"(stdio 流
    // 关闭)要等占着管道的孤儿进程自己退出才触发,如果那个孤儿进程是长期运行的服务,永远等不到。
    // 修法:改成以"exit"为准——它代表命令本身真的跑完了,不该被"某个继承了 fd 的孙进程还活着"
    // 卡住;"exit"后短暂等一小段时间(处理数据事件的正常异步延迟),等不到"close"就用已攒到的
    // 输出收尾,不再无限等。
    let exitCode: number | null = null;
    child.on("error", (e) => { stderr += String((e as Error).message ?? e); finish(1); });
    child.on("close", (code) => finish(typeof code === "number" ? code : (exitCode ?? 1)));
    child.on("exit", (code) => {
      exitCode = typeof code === "number" ? code : 1;
      exitGraceTimer = setTimeout(() => finish(exitCode!), 300);
    });

    registry?.register(regId, () => {
      if (done) return; // 命令恰好在这一瞬间自然结束了,done 标志位保证只 settle 一次
      done = true;
      // 解绑原来的 abort 监听器:过继之后,终止这个进程的唯一入口应该是 JobStop(processManager
      // 生命周期管),不能让这条 ctx.signal 上的旧 onAbort 继续认领"我负责杀它"。
      if (signal) signal.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      const id = processManager.adopt(child, command, cwd, { stdout, stderr });
      resolve({
        stdout: `已转后台(id=${id})。把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。JobOutput 仅用于具体进度查询。`,
        stderr: "", code: 0, aborted: false, elapsedMs: Date.now() - startTime, converted: true,
      });
    });
  });
}

export const execShellTool = defineTool({
  name: "Bash",
  description:
    "在工作区执行 shell 命令(git、测试、构建等),返回输出和退出码。前台没有超时,会一直等到命令自己结束;预计超过几分钟或不会自己退出的(服务、watch)用 background=true,结果完成后自动送达,不要轮询,先做别的事或结束回合;需要排查用 JobOutput,不要了用 JobStop。要一直跑着的服务加 service=true。查文件内容用 Grep、找文件用 Glob、读文件用 Read、写文件用 Write/Edit,不要用 Bash 代替。加参数前先弄清工具默认行为,默认往往就是最优策略。",
  descriptionEn:
    "Run a shell command in the workspace (git, tests, builds…), returning output and exit code. Foreground has no timeout and waits until the command exits; for anything likely to take more than a few minutes or that never exits (servers, watch), use background=true — the result is delivered automatically, so don't poll; do other work or end the turn. Use JobOutput to investigate and JobStop when no longer needed. Add service=true for services that should keep running. Use Grep for content search, Glob to find files, Read to read and Write/Edit to write — not Bash. Understand a tool's default behavior before adding flags; the default is often the best strategy.",
  capability: "exec",
  approval: "required",
  schema: z.object({
    command: z.string().describe("要执行的 shell 命令"),
    description: z.string().optional().describe("一句话说明这条命令做什么"),
    background: z.boolean().optional().describe("后台运行"),
    service: z.boolean().optional().describe("配合 background:要一直运行的服务(开发服务器、数据库);构建、测试不要设"),
    dangerouslyDisableSandbox: z.boolean().optional().describe("绕过沙箱(仅 DAO_SANDBOX=1 时有意义,确认是沙箱导致失败才用,会要求审批)"),
  }),
  // 参数级自检(只能收紧):隐藏 Unicode、绕过沙箱 → 强制确认。灾难命令由 permissions/hardline.ts 统一判定。
  checkPermissions: (argsJson) => {
    try {
      const parsed = JSON.parse(argsJson) as { command?: string; dangerouslyDisableSandbox?: boolean };
      if (typeof parsed.command === "string" && hasSuspiciousUnicode(parsed.command)) return "ask";
      // dangerouslyDisableSandbox=true -> 强制审批(绕过沙箱是高风险操作)
      if (parsed.dangerouslyDisableSandbox === true) return "ask";
    } catch { /* 参数未成形 */ }
    return null;
  },
  handler: async (args, ctx) => {
    // 反 sleep 探测:纯 sleep 命令(如 "sleep 15")几乎只用于等待后台任务/进程完成,
    // 这是明确的反模式--后台任务和后台 shell 完成时结果会自动通知,不需要 sleep 等待。
    // 拦截并给出正确指导,而不是让模型白白烧时间。
    // 匹配纯 sleep、以及"sleep N && 后续命令"(复合命令以 sleep 打头,本质是等定时)。
    // 阈值 ≥2 秒(与 CC 对齐):≥2 秒的纯 sleep 几乎没有正当用途,真正需要等就用 background。
    const SLEEP_PREFIX_RE = /^\s*sleep\s+(\d+(?:\.\d+)?)\s*(?:&&|;|\||$)/;
    const sleepMatch = SLEEP_PREFIX_RE.exec(args.command);
    if (sleepMatch) {
      const seconds = parseFloat(sleepMatch[1]!);
      if (seconds >= 2) {
        return `不要用 sleep 阻塞等待。后台 shell(background=true)和后台子代理完成时会自动通知你--` +
          `把不依赖结果的事做完,一句话说明状态后结束回合,结果会作为新消息送达。\n` +
          `如果你确实需要等待(如等端口可用、等容器启动),用 Bash 的 background 参数起后台命令,` +
          `然后结束回合,完成后会自动唤醒你,无需重复查询。\n` +
          `你刚才的命令等了 ${seconds} 秒--这段时间整个 dao 会话被完全阻塞,无法响应用户输入。`;
      }
    }
    if (args.service && !args.background) return "service=true 只能和 background=true 一起用(常驻服务要在后台跑)。命令未执行。";
    if (args.background) {
      const id = await processManager.startManaged(args.command, (ctx.cwd ?? ctx.workspaceRoot), { service: args.service });
      return args.service
        ? `已在后台启动常驻服务(id=${id}),会话不会等它结束。报告服务可用前先实际探测就绪(如 curl 端口、看日志里的就绪行);不再需要时用 JobStop ${id} 停止。`
        : `已在后台启动(id=${id})。把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。JobOutput 仅用于具体进度查询。`;
    }
    // 主代理在前台写"循环 + sleep"等后台任务:任一后台任务完成就提前结束这条轮询(子代理不适用)。
    const watcher = !ctx.subagentDepth && isPollingLoop(args.command) ? watchBackgroundCompletion(ctx, ctx.signal) : undefined;
    const r = await runForeground(args.command, (ctx.cwd ?? ctx.workspaceRoot), watcher?.signal ?? ctx.signal, args.dangerouslyDisableSandbox, ctx.headless, ctx.foregroundRegistry);
    const finishedBy = watcher?.finishedBy();
    watcher?.dispose();
    if (r.converted) return r.stdout; // Ctrl+B 转后台:干净返回,不走下面 exit code/运行时长的拼接
    const parts: string[] = [];
    if (r.stdout.trim()) parts.push(r.stdout.trimEnd());
    if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trimEnd()}`);
    parts.push(finishedBy
      ? `[轮询已提前结束,运行 ${Math.round(r.elapsedMs / 1000)}s] 后台任务「${finishedBy}」已完成,结果会作为新消息送达。不要用循环等待后台任务,结束回合即可。`
      : r.aborted ? `[已中断,运行 ${Math.round(r.elapsedMs / 1000)}s]` : `[exit ${r.code},运行 ${Math.round(r.elapsedMs / 1000)}s]`);
    return spillOutput(parts.join("\n"), (ctx.cwd ?? ctx.workspaceRoot));
  },
});
