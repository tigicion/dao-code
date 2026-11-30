import { isPollingLoop, watchBackgroundCompletion } from "./wait_loop.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync, copyFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineTool } from "./types.js";
import { processManager } from "./process_manager.js";
import { spillOutput } from "./spill.js";
import { hasSuspiciousUnicode } from "../permissions/sanitize.js";
import { scrubbedEnv } from "./safe_env.js";
import { sandboxSpawn } from "./sandbox.js";
import { walkFiles } from "./walk.js";
import { PKG_MGR_TIMEOUT_RE } from "./pkg_mgr_pattern.js";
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
// python3 -c/python -c 内联脚本识别:一次性文本/日志分析动不动就现写 python 脚本,是观测到的
// 真实反模式(session 20260719-194639-mal7 里翻 evolution-log.md 找从未通过的题目,连续 20 次
// Bash 拼 grep/sed;分析自己的 session 日志又连续 10 次 python3 -c——而且事后核对,那 10 次里
// 涉及的文件全部 <20KB,一次 Read 就能读完,没有一次真的需要脚本)。两层拦截:
// 1) 命令里能提取出一个"存在且不大"的文件路径 → 直接第一次就拦,不等它攒够次数;
// 2) 提取不到路径(纯计算、走 stdin 等)时退回"连续出现"计数,≥3 次才提醒一次,避免
//    偶尔一次正当的 JSON/结构化解析(Grep 做不到)也被念叨。
const PYTHON_INLINE_RE = /(?:^|[\s;&|])python3?\s+-c\b/;
// 粗略识别命令里提到的、看起来像数据/文本文件的路径(带引号或裸词,以常见文本类扩展名结尾)。
const FILE_PATH_RE = /(['"]?)([.\w/][\w./-]*\.(?:jsonl?|md|txt|log|csv|ya?ml|toml|ini|tsv))\1/g;
// 门槛跟 Read 工具自己的默认单次读取上限(2000 行)对齐:没必要为了精确算行数先整份读进内存,
// 常见文本行密度下 200KB 大致对应几千行量级,用字节数打个粗略折算够用了。
const SMALL_FILE_BYTES = 200 * 1024;

function findSmallReferencedFile(command: string, cwd: string): { rel: string; bytes: number } | null {
  const re = new RegExp(FILE_PATH_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) {
    const rel = m[2]!;
    const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
    try {
      const st = statSync(abs);
      if (st.isFile() && st.size <= SMALL_FILE_BYTES) return { rel, bytes: st.size };
    } catch { /* 路径解析失败或文件不存在,不是本次拦截的目标,试下一个候选 */ }
  }
  return null;
}

// 粗略识别命令里提到的、看起来像数据库主文件的路径(带引号或裸词,以常见数据库扩展名结尾)。
// 真实撞见(db-wal-recovery 复测,2026-07-27):模型对可能已损坏的数据库跑 `sqlite3.connect()`
// 这类"看起来只读"的查询,SQLite 自己检测到 WAL 校验不过就把 WAL 文件删了,原始证据从此
// 不可逆丢失——之前只在工具描述里加过一句"先备份再探查"的文字提示(c122b8a),但这条提示
// 只是软性建议、不是硬约束,同一天(iteration 12)和这次复测都验证过模型不一定会想起来照做。
// 改成硬约束:命令里引用了数据库主文件,就在真正执行前自动备份它和它的 WAL/SHM/journal
// 边车文件(哪怕命令文本里没有直接提到这些边车文件——它们正是最容易被隐式改写/删除的那批,
// 例:命令只写了 `main.db`,但真正会被 SQLite 静默消耗掉的是 `main.db-wal`)。零阻塞、
// 零额外确认——备份只是多一份磁盘拷贝,不会误伤任何正当操作,唯一的成本是极少量的磁盘空间。
// 扩展名不止 SQLite:同样"打开/修复即可能被引擎自动改写"的单文件存储还有 Redis(.rdb/.aof——
// `redis-check-aof --fix` 这类修复命令会把 AOF 原地截断到最后一条完整命令)、Firebird/
// Interbase(.fdb/.gdb)、KeePass(.kdbx)、dBase/FoxPro(.dbf)。挂载镜像(mount 不带
// `-o ro`)、git 历史取证(gc/prune 清掉悬空对象)这类不是靠文件后缀识别的场景暂不在此列,
// 需要按命令名单独判断,和这里的"认后缀"机制不同构,留给以后有真实场景撞见时再单独设计。
// 扩展名后缀加 (?![\w]) 边界:纯 "db" 是 "db3"/"dbf" 的前缀,alternation 按列出顺序匹配、
// 不是按最长匹配优先——不加这个边界的话 "table.dbf" 会被 "db" 抢先截断匹配掉,吞掉合法的
// "f" 尾巴,导致按错误的文件名("table.db")去找文件,实际存在的是"table.dbf"因而找不到。
const DB_MAIN_FILE_RE = /(['"]?)([.\w/][\w./-]*\.(?:db|db3|sqlite3?|mdb|accdb|rdb|aof|fdb|gdb|kdbx|dbf)(?!\w))\1/gi;
const DB_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"];
const DB_BACKUP_SUFFIX = ".dao-backup";

function findUnbackedDbFiles(command: string, cwd: string): { rel: string; abs: string }[] {
  const re = new RegExp(DB_MAIN_FILE_RE.source, "gi");
  const candidates = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) {
    const rel = m[2]!;
    candidates.add(rel);
    for (const suf of DB_SIDECAR_SUFFIXES) candidates.add(rel + suf);
  }
  const out: { rel: string; abs: string }[] = [];
  for (const rel of candidates) {
    const abs = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
    try {
      if (!statSync(abs).isFile()) continue;
    } catch { continue; } // 路径解析失败或文件不存在,不是备份目标
    try {
      statSync(abs + DB_BACKUP_SUFFIX);
      continue; // 已经备份过(哪怕是更早一次调用备份的),不重复覆盖——要保留的是最早的干净版本
    } catch { /* 还没备份过 */ }
    out.push({ rel, abs });
  }
  return out;
}

function backupDbFilesBeforeExec(command: string, cwd: string): string | null {
  const targets = findUnbackedDbFiles(command, cwd);
  if (!targets.length) return null;
  const backed: string[] = [];
  for (const t of targets) {
    try {
      copyFileSync(t.abs, t.abs + DB_BACKUP_SUFFIX);
      backed.push(t.rel);
    } catch { /* 备份本身失败(权限/磁盘满等)不阻断原命令,只是少一层保险 */ }
  }
  if (!backed.length) return null;
  return `[自动备份] 检测到命令涉及数据库文件,已在执行前备份到同名 + ${DB_BACKUP_SUFFIX} 后缀` +
    `(${backed.join("、")})——有些"看起来只读"的操作(如对可能损坏的数据库跑查询)可能被数据库` +
    `引擎自动修复/重写甚至删除原始文件,先备份可以保住能验证假设的原始证据。`;
}

// 会话结束时清理本次运行产生的所有 .dao-backup 文件——它们只是执行过程中的安全网,任务结束后
// 留在工作区没有意义,还可能被判分脚本当成意外多出来的文件。递归扫全部工作区(复用 walkFiles,
// 跳过 node_modules/.git 等常见目录),逐个删除;单个文件删除失败(权限等)不影响其它文件,
// 也不影响会话正常退出。
export async function cleanupDbBackups(workspaceRoot: string): Promise<number> {
  let n = 0;
  for await (const { abs } of walkFiles(workspaceRoot)) {
    if (!abs.endsWith(DB_BACKUP_SUFFIX)) continue;
    try {
      await unlink(abs);
      n++;
    } catch { /* 删除失败不影响会话退出,顶多留一个无害的备份文件 */ }
  }
  return n;
}

// 进程内存活的连续计数(第 2 层兜底用),不跟着 ctx 走(ctx 每次调用都是新对象,存不住跨调用状态)。
let pythonInlineStreak = 0;
let pythonInlineNudged = false;

// 运行时崩溃信号(检测 exec_shell 的 stdout+stderr/退出码,不针对任何具体题面写死)——真实撞见:
// gpt2-codegolf 0801-hardgate 复测,headless"第一步必须用TodoWrite"硬拦截已生效(见
// types.ts todoWriteRequired 字段),模型第一步确实建了计划,但计划全程只勾状态、内容一字
// 未拆细,最终 gpt2.c 编译通过却运行时崩 malloc(): corrupted top size——崩溃这条新信息
// 出现的那一刻,清单本该被更新(比如新增一项"排查内存越界"),但机制只管过"第一步",没管
// "运行时冒出会改变计划的新信息时要不要回头改计划"这道缺口。这里补上:检测到崩溃特征后,
// 复用同一个 todoWriteRequired 硬拦截 gate 重新武装(done=false),下一批工具调用如果不含
// TodoWrite 会被 executeToolCalls 拒绝——不新增拦截逻辑,只是多一个"何时重新触发"的入口。
const CRASH_SIGNATURES = [
  /Segmentation fault/i,
  /core dumped/i,
  /\bSIG(SEGV|ABRT|ILL|FPE|BUS)\b/,
  /malloc\(\):\s*(corrupted|invalid)/i,
  /free\(\):\s*(invalid|double free)/i,
  /double free or corruption/i,
  /stack smashing detected/i,
  /AddressSanitizer/,
  /^Aborted(?:\s*\(core dumped\))?\s*$/m,
];
// 128+信号号:132=SIGILL,134=SIGABRT,135=SIGBUS,136=SIGFPE,139=SIGSEGV。不含137(SIGKILL)——
// 常是外部超时/OOM killer/沙箱终止,不代表程序自身逻辑有 bug,不该触发"计划要不要改"的重估。
const CRASH_EXIT_CODES = new Set([132, 134, 135, 136, 139]);

function matchesCrashSignature(output: string, exitCode: number): boolean {
  if (CRASH_EXIT_CODES.has(exitCode)) return true;
  return CRASH_SIGNATURES.some((re) => re.test(output));
}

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
      // 后台命令一定会真正执行,备份放在这里(不像下面 foreground 分支,还有可能被
      // python-inline 小文件拦截提前返回、命令根本没跑,那种情况不该白白备份一次)。
      const dbBackupNotice = backupDbFilesBeforeExec(args.command, ctx.cwd ?? ctx.workspaceRoot);
      ctx.pendingUnverifiedWrites?.clear(); // 真实发起了一次执行——不判定是否针对某个具体文件,任何一次执行都算已有反馈
      const id = await processManager.startManaged(args.command, (ctx.cwd ?? ctx.workspaceRoot), { service: args.service });
      const started = args.service
        ? `已在后台启动常驻服务(id=${id}),会话不会等它结束。报告服务可用前先实际探测就绪(如 curl 端口、看日志里的就绪行);不再需要时用 JobStop ${id} 停止。`
        : `已在后台启动(id=${id})。把不依赖结果的事做完,一句话说明状态后结束回合;结果会作为新消息送达,不要等待或轮询。JobOutput 仅用于具体进度查询。`;
      return dbBackupNotice ? `${dbBackupNotice}\n${started}` : started;
    }
    const isPythonInline = PYTHON_INLINE_RE.test(args.command);
    if (isPythonInline) {
      // 第 1 层:命令里能认出一个"存在且不大"的文件 → 不等攒够次数,第一次就拦下来不执行,
      // 直接告诉它 Read/Grep 一次到位——这才是"根本上第一次就引导对",而不是纵容它先错3次。
      const small = findSmallReferencedFile(args.command, ctx.cwd ?? ctx.workspaceRoot);
      if (small) {
        return `不用写 python 脚本——${small.rel} 只有 ${(small.bytes / 1024).toFixed(1)}KB,一次 Read 就能读完,` +
          `或用 Grep 定位关键字,都比现写 -c 脚本更快。命令未执行;如果这份数据确实需要脚本才能处理` +
          `(比如要跨多个文件聚合、算法本身复杂),说明理由后可以重新发起。`;
      }
      pythonInlineStreak += 1;
    } else { pythonInlineStreak = 0; pythonInlineNudged = false; }
    // 执行前自动备份命令里涉及的数据库文件(及其 WAL/SHM/journal 边车文件)——硬约束,
    // 不依赖模型记不记得先备份;备份本身不阻塞、不影响命令是否执行,只是多一份磁盘拷贝。
    const dbBackupNotice = backupDbFilesBeforeExec(args.command, ctx.cwd ?? ctx.workspaceRoot);
    ctx.pendingUnverifiedWrites?.clear(); // 真实发起了一次执行(即便报错/中断)——不判定是否针对某个具体文件,任何一次执行都算已有反馈
    // 主代理在前台写"循环 + sleep"等后台任务:任一后台任务完成就提前结束这条轮询(子代理不适用)。
    const watcher = !ctx.subagentDepth && isPollingLoop(args.command) ? watchBackgroundCompletion(ctx, ctx.signal) : undefined;
    const r = await runForeground(args.command, (ctx.cwd ?? ctx.workspaceRoot), watcher?.signal ?? ctx.signal, args.dangerouslyDisableSandbox, ctx.headless, ctx.foregroundRegistry);
    const finishedBy = watcher?.finishedBy();
    watcher?.dispose();
    if (r.converted) return r.stdout; // Ctrl+B 转后台:干净返回,不走下面 exit code/运行时长的拼接
    if (ctx.headless && ctx.todoWriteRequired && matchesCrashSignature(r.stdout + r.stderr, r.code)) {
      ctx.todoWriteRequired.done = false; // 崩溃是会改变计划的新信息,重新武装"下一步先过TodoWrite"这道 gate
    }
    const parts: string[] = [];
    if (dbBackupNotice) parts.push(dbBackupNotice);
    if (r.stdout.trim()) parts.push(r.stdout.trimEnd());
    if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trimEnd()}`);
    parts.push(finishedBy
      ? `[轮询已提前结束,运行 ${Math.round(r.elapsedMs / 1000)}s] 后台任务「${finishedBy}」已完成,结果会作为新消息送达。不要用循环等待后台任务,结束回合即可。`
      : r.aborted ? `[已中断,运行 ${Math.round(r.elapsedMs / 1000)}s]` : `[exit ${r.code},运行 ${Math.round(r.elapsedMs / 1000)}s]`);
    if (isPythonInline && pythonInlineStreak >= 3 && !pythonInlineNudged) {
      pythonInlineNudged = true;
      parts.push(
        `[提示] 连续 ${pythonInlineStreak} 次用 python3 -c 内联脚本做一次性分析——简单文本/日志搜索优先用 Grep` +
        `(支持 context/glob/type,一次到位、不占审批);要通读一份文件再决策,用 Read 一口气读完,别反复换关键词试探;` +
        `确实需要的复杂解析/多步逻辑,Write 成一个 .py 文件再跑,比每次现写现丢更容易复用调试;范围广、要点分散的调查` +
        `可以考虑派 explore 子代理去做。`,
      );
    }
    // 包管理器命令(apt-get/apt/dpkg)被中断打断,可能把 dpkg 事务留在半途(interrupted 态)——
    // 不自动恢复的话,这个损坏会悄悄传染到本次会话之后所有包管理操作,甚至连累到别处
    // (真实撞见:merge-diff-arc-agi-task 任务,算法本身完全正确,纯因为早先一次 apt-get
    // 被前台超时强杀在事务中途、dpkg 卡在 interrupted 态,导致 verifier 自己装 curl/uv 也
    // 失败、pytest 从未跑起来,判了 0 分——这是第2次独立复现同一个具体机制,不是孤立事件)。
    // 触发条件原本是"仅我们自己的超时打断"(显式排除用户主动 abort)——去掉 timeout 机制后,
    // DAO 自己已经不会再主动打断任何前台命令,abort(ESC/信号中断)成了这类命令唯一还会被
    // 打断的途径,所以改成在 abort 时也触发;dpkg --configure -a 本身幂等、安全,多跑一次
    // 不会有副作用,失败也不影响本次调用正常返回。
    if (r.aborted && PKG_MGR_TIMEOUT_RE.test(args.command)) {
      let fix = await runForeground("dpkg --configure -a", (ctx.cwd ?? ctx.workspaceRoot));
      if (fix.code !== 0) {
        // 真实撞见(merge-diff-arc-agi-task 复测):第一次恢复尝试就失败过——猜测是刚被杀掉的
        // 包管理器进程还没来得及释放 dpkg 锁,恢复命令撞了个空。等一小段时间再试一次,
        // dpkg --configure -a 本身幂等安全,重试不会有副作用,只是给锁释放留出窗口。
        await new Promise((resolve) => setTimeout(resolve, 2000));
        fix = await runForeground("dpkg --configure -a", (ctx.cwd ?? ctx.workspaceRoot));
      }
      parts.push(
        fix.code === 0
          ? "[自动恢复] 检测到包管理器命令被中断打断,已跑 `dpkg --configure -a` 修复 dpkg 状态,可以重试。"
          : `[自动恢复失败] 检测到包管理器命令被中断打断,尝试 \`dpkg --configure -a\` 修复但仍失败(已重试1次)——继续前建议手动确认 dpkg 状态。${fix.stderr.trim() ? `\n[恢复命令输出]\n${fix.stderr.trim()}` : ""}`,
      );
    }
    return spillOutput(parts.join("\n"), (ctx.cwd ?? ctx.workspaceRoot));
  },
});
