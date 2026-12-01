import { ManagedShell } from "./managed_shell.js";
import type { BackgroundStore } from "../session/background_store.js";
import { randomUUID } from "node:crypto";
import type { ExecutionEvent, ExecutionSnapshot } from "../agent/background_types.js";
import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync, readSync, statSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { scrubbedEnv } from "./safe_env.js";
import { sandboxSpawn } from "./sandbox.js";
import { t } from "../i18n/i18n.js";

// 杀整个进程组(detached 下 child 是组长,-pid 杀它及其 shell 派生的所有孙进程,避免孤儿)。
function killTree(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch {}
  }
}

interface BgProc {
  id: string;
  sessionId?: string; // 启动时所属会话;切换会话后只看得到、停得了本会话的进程
  service?: boolean; // 常驻服务:会话不等它结束
  runId: string;
  cancelRequested?: boolean;
  command: string;
  child: ChildProcess;
  stdoutPath: string;
  stderrPath: string;
  stdoutOffset: number; // poll() 已读到的字节偏移,增量读取用
  stderrOffset: number;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  notified: boolean; // 进程退出时已入队通知(防 poll/JobStop 重复入队)
}

export interface PollResult {
  status: "running" | "exited";
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
}

// 读文件里 [offset, EOF) 这一段新增内容;文件还不存在(比如 child 还没来得及第一次写)当空串处理。
function readNewBytes(filePath: string, offset: number): { text: string; newOffset: number } {
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    return { text: "", newOffset: offset };
  }
  if (size <= offset) return { text: "", newOffset: offset };
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    return { text: buf.toString("utf8"), newOffset: size };
  } finally {
    closeSync(fd);
  }
}

class ProcessManager {
  private durable?: BackgroundStore;
  private managed = new Map<string, ManagedShell>();
  private managedOffsets = new Map<string, {out:number;err:number}>();
  private sessionId?: string;
  /** SIGTERM 之后等待多久再补 SIGKILL(测试可调小)。 */
  killGraceMs = 5000;
  bindStore(store: BackgroundStore) { this.durable=store; this.sessionId=store.sessionId; }
  /** 当前会话;此后新进程归属它,列表/查询/停止只针对它的进程。 */
  setSession(id: string | undefined) { this.sessionId = id; }
  private own(id: string) { const p = this.procs.get(id); return p && p.sessionId === this.sessionId ? p : undefined; }
  private emitManaged = (event: ExecutionEvent) => { for(const cb of this.listeners) cb(event); this.notify(); };
  async startManaged(command:string,cwd:string,opts:{service?:boolean}={}) {
    if(!this.durable) return this.start(command,cwd,opts);
    const shell=await ManagedShell.start(this.durable,command,cwd,this.emitManaged,opts);
    this.managed.set(shell.snapshot.taskId,shell);return shell.snapshot.taskId;
  }
  async recover(snapshot:ExecutionSnapshot) {
    if(!this.durable)throw new Error("持久会话未绑定。");
    const shell=new ManagedShell(this.durable,snapshot,this.emitManaged);this.managed.set(snapshot.taskId,shell);
    await shell.connect();
  }
  detach() { for(const shell of this.managed.values())shell.disconnect(); this.managed.clear();this.managedOffsets.clear();this.durable=undefined; }
  private procs = new Map<string, BgProc>();
  private counter = 0;
  private onChangeCb: (() => void) | undefined;
  private notify = () => this.onChangeCb?.();
  private listeners = new Set<(event: ExecutionEvent) => void>();
  subscribe(cb: (event: ExecutionEvent) => void) {
    this.listeners.add(cb);
    for (const p of this.procs.values()) if (p.status === "running") p.child.ref();
    return () => {
      this.listeners.delete(cb);
      if (!this.listeners.size) for (const p of this.procs.values()) p.child.unref();
    };
  }
  private publish(p: BgProc, type: "started" | "progress" | "completed" | "failed" | "canceled") {
    const snapshot: ExecutionSnapshot = { taskId: p.id, runId: p.runId, kind: "shell", background: true,
      recovery:"legacy-adopted", ...(p.service ? { service: true } : {}), description: p.command, status: p.status === "running" ? (p.cancelRequested ? "canceling" : "running") : (p.cancelRequested ? "canceled" : p.exitCode === 0 ? "completed" : "failed"),
      result: p.status === "exited" ? `exit=${p.exitCode}, signal=${p.signal}; stdout: ${p.stdoutPath}; stderr: ${p.stderrPath}` : undefined };
    for (const cb of this.listeners) cb({ type, snapshot });
    this.notify();
  }

  // 已退出进程保留供 JobOutput 查最终状态,但无限累积会泄漏内存。
  // 超过上限时删掉最老的已退出进程条目。
  private static readonly MAX_FINISHED_PROCS = 200;
  private gcFinished() {
    let finished = 0;
    for (const p of this.procs.values()) if (p.status === "exited") finished++;
    if (finished <= ProcessManager.MAX_FINISHED_PROCS) return;
    const old = [...this.procs.values()]
      .filter((p) => p.status === "exited")
      .sort((a, b) => (b.exitCode ?? 0) - (a.exitCode ?? 0)); // 顺序不重要,只要稳定删一批
    for (const p of old.slice(0, finished - ProcessManager.MAX_FINISHED_PROCS)) this.procs.delete(p.id);
  }

  onChange(cb: () => void): void { this.onChangeCb = cb; }

  start(command: string, cwd: string, opts: { service?: boolean } = {}): string {
    const id = `proc-${++this.counter}`;
    const runId = randomUUID();
    const logDir = path.join(cwd, ".dao", "bg", `${id}-${runId}`);
    mkdirSync(logDir, { recursive: true });
    const stdoutPath = path.join(logDir, "stdout.log");
    const stderrPath = path.join(logDir, "stderr.log");
    // 关键:stdio 落文件而不是 pipe。pipe 的另一头连着 DAO 自己这个进程,DAO 退出时 pipe 被关闭,
    // 子进程下次往 stdout/stderr 写东西就会收到 SIGPIPE(默认行为是终止)——这正是"DAO 自己测的时候
    // 服务还活着、退出后再连就没了"的真实成因,不是被谁显式杀掉的。落文件 + unref() 才是真正独立于
    // DAO 自身进程生命周期的后台执行,DAO 退出后子进程能继续跑、日志也能持续写。
    const outFd = openSync(stdoutPath, "a");
    const errFd = openSync(stderrPath, "a");
    const sb = sandboxSpawn(command, cwd); // S4 沙箱(启用时)
    const child = sb && !("error" in sb)
      ? spawn(sb.file, sb.args, { cwd, detached: true, stdio: ["ignore", outFd, errFd], env: scrubbedEnv() })
      : spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", outFd, errFd], env: scrubbedEnv() }); // S5.2 env 脱敏
    closeSync(outFd);
    closeSync(errFd); // spawn 内部已 dup,父进程这两个 fd 用不上了,不关会泄漏
    if (!this.listeners.size) child.unref(); // 有调度器时保持事件循环存活,解除订阅后才独立运行
    const proc: BgProc = {
      id, runId, sessionId: this.sessionId, service: opts.service,
      command,
      child,
      stdoutPath,
      stderrPath,
      stdoutOffset: 0,
      stderrOffset: 0,
      status: "running",
      exitCode: null,
      signal: null,
      notified: false,
    };
    child.once("error", (error) => {
      if (proc.notified || this.procs.get(id) !== proc) return;
      proc.status = "exited"; proc.exitCode = -1; proc.notified = true;
      appendFileSync(proc.stderrPath, String(error) + "\n");
      this.publish(proc, proc.cancelRequested ? "canceled" : "failed");
    });
    child.on("close", (code, signal) => {
      proc.status = "exited";
      proc.exitCode = code;
      proc.signal = signal;
      // 进程退出时发布一次终态事件,经调度器在下一个回合边界送达模型;notified 防止重复发布。
      // 事件带 runId:仍在等旧执行的 Runtime 能确认取消,已 reset 的 Runtime 会丢弃旧 runId。
      if (!proc.notified) {
        proc.notified = true;
        this.publish(proc, proc.cancelRequested ? "canceled" : code === 0 ? "completed" : "failed");
      }
      this.gcFinished();
    });
    this.procs.set(id, proc);
    this.publish(proc, "started");
    return id;
  }

  // 接管一个【已经在跑】的前台子进程(不是自己 spawn 的)—— Ctrl+B 转后台用。
  // 前台路径(exec_shell.ts runForeground)用 pipe 收集输出到内存字符串,跟 start() 的落文件方式不同;
  // 这里做一次性引导写入(把接管前已经攒下的 buffered 内容写进文件)+ 后续增量追加到同一批文件,
  // 这样接管完成后这个进程在 poll()/kill()/退出通知上跟 start() 建的进程完全同构,不用改那些逻辑。
  adopt(child: ChildProcess, command: string, cwd: string, buffered: { stdout: string; stderr: string }): string {
    const id = `proc-${++this.counter}`;
    const runId = randomUUID();
    const logDir = path.join(cwd, ".dao", "bg", `${id}-${runId}`);
    mkdirSync(logDir, { recursive: true });
    const stdoutPath = path.join(logDir, "stdout.log");
    const stderrPath = path.join(logDir, "stderr.log");
    // 引导写入:接管前已经产出、只存在于调用方内存里的那部分输出,先落盘,不然这部分内容永久丢失。
    writeFileSync(stdoutPath, buffered.stdout);
    writeFileSync(stderrPath, buffered.stderr);
    const proc: BgProc = {
      id, runId, sessionId: this.sessionId, command, child, stdoutPath, stderrPath,
      // offset 从 0 开始,不是引导内容的字节长度:接管前的输出只存在于调用方内存里,没人通过
      // JobOutput 读过它——第一次 poll() 就该把引导内容 + 后续新增内容一起读到,不能让它凭空消失。
      stdoutOffset: 0,
      stderrOffset: 0,
      status: "running",
      exitCode: null,
      signal: null,
      notified: false,
    };
    // 接管后的新增输出:直接追加写文件(调用方在过继前应该已经摘掉自己的 "data" 监听器,
    // 见 exec_shell.ts 的过继逻辑;这里只管接手之后的部分,不关心过继前谁在监听)。
    child.stdout?.on("data", (d: Buffer) => appendFileSync(stdoutPath, d));
    child.stderr?.on("data", (d: Buffer) => appendFileSync(stderrPath, d));
    // adopt 的子进程用 pipe(不是文件 fd),exit 后 pipe 里可能还有未读完的 data。
    // 用 close(stdio 流完全关闭)而非 exit 标记 exited,确保 poll() 看到 exited 时
    // 文件里已包含全部输出——exit 先触发但 data 事件可能还在 flush pipe 残留。
    child.once("error", (error) => {
      if (proc.notified || this.procs.get(id) !== proc) return;
      proc.status = "exited"; proc.exitCode = -1; proc.notified = true;
      appendFileSync(proc.stderrPath, String(error) + "\n");
      this.publish(proc, proc.cancelRequested ? "canceled" : "failed");
    });
    child.on("close", (exitCode, exitSignal) => {
      proc.status = "exited";
      proc.exitCode = exitCode;
      proc.signal = exitSignal;
      if (!proc.notified) {
        proc.notified = true;
        this.publish(proc, proc.cancelRequested ? "canceled" : exitCode === 0 ? "completed" : "failed");
      }
      this.gcFinished();
    });
    this.procs.set(id, proc);
    this.publish(proc, "started");
    return id;
  }

  poll(id: string): PollResult {
    const managed=this.managed.get(id);
    if(managed) {
      if(managed.snapshot.status==="unknown")throw new Error(t("bg.unknownStatus"));
      const offset=this.managedOffsets.get(id)??{out:0,err:0};
      const out=readNewBytes(path.join(managed.dir,"stdout.log"),offset.out),err=readNewBytes(path.join(managed.dir,"stderr.log"),offset.err);
      this.managedOffsets.set(id,{out:out.newOffset,err:err.newOffset});
      return {status:["running","canceling"].includes(managed.snapshot.status)?"running":"exited",stdout:out.text,stderr:err.text,exitCode:managed.state?.exitCode??null,signal:managed.state?.signal??null};
    }
    const p = this.own(id);
    if (!p) throw new Error(`未知后台进程:${id}`);
    const out = readNewBytes(p.stdoutPath, p.stdoutOffset);
    const err = readNewBytes(p.stderrPath, p.stderrOffset);
    p.stdoutOffset = out.newOffset;
    p.stderrOffset = err.newOffset;
    return {
      status: p.status,
      stdout: out.text,
      stderr: err.text,
      exitCode: p.exitCode,
      signal: p.signal,
    };
  }

  kill(id: string): void {
    const managed=this.managed.get(id);if(managed){managed.cancel();return;}
    const p = this.own(id);
    if (!p) throw new Error(`未知后台进程:${id}`);
    if (p.status === "exited" || p.cancelRequested) return;
    p.cancelRequested = true;
    killTree(p.child, "SIGTERM");
    // 拦截了 SIGTERM 的进程:宽限期后仍未退出就强制 SIGKILL,不让任务永远卡在 canceling。
    const child = p.child;
    setTimeout(() => { if (p.status === "running") killTree(child, "SIGKILL"); }, this.killGraceMs).unref();
    this.publish(p, "progress");
  }

  // 全部后台进程的一行概览(JobOutput 列表用);exited 的进程在被回收前也会列出。
  list(): { id: string; status: "running" | "exited"; command: string }[] {
    const rows: { id: string; status: "running" | "exited"; command: string }[] = [];
    for (const [id, m] of this.managed) rows.push({ id, status: ["running", "canceling"].includes(m.snapshot.status) ? "running" : "exited", command: m.snapshot.description });
    for (const p of this.procs.values()) if (p.sessionId === this.sessionId) rows.push({ id: p.id, status: p.status, command: p.command });
    return rows;
  }

  runningCount(): number {
    let n = [...this.managed.values()].filter(s=>["running","canceling"].includes(s.snapshot.status)).length;
    for (const p of this.procs.values()) if (p.status === "running" && p.sessionId === this.sessionId) n++;
    return n;
  }

  reset(): void {
    for(const shell of this.managed.values()) { try {shell.cancel();} catch {} shell.disconnect(); }
    this.managed.clear();this.managedOffsets.clear();
    for (const p of this.procs.values()) {
      if (p.status !== "running") continue;
      p.cancelRequested = true;
      killTree(p.child, "SIGKILL");
      this.publish(p, "progress");
    }
    this.procs.clear();
    this.counter = 0;
  }
}

export const processManager = new ProcessManager();
