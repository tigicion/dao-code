import type { ContentPart } from "../client/types.js";
import type { Session } from "../session/session.js";
import { BackgroundDelivery } from "./background_delivery.js";
import type { BackgroundRuntime } from "./background_runtime.js";
import type { SessionState, TurnOutcome, WaitHandle } from "./background_types.js";

export interface SchedulerStatus { state: SessionState; waiting?: { count: number }; runningTasks: number }
export interface SchedulerDeps {
  runtime: BackgroundRuntime;
  session: Session;
  save: () => void | Promise<void>;
  run: (signal: AbortSignal, boundary: (mode?: "peek") => Promise<boolean>) => Promise<TurnOutcome>;
  user: (text: string | ContentPart[]) => Promise<boolean | void>;
  notice?: (text: string) => void;
}

export class SessionScheduler {
  private state: SessionState = "idle";
  /** 仅旧记录恢复出的等待句柄;新会话按事件等待,不再登记句柄。 */
  private wait?: WaitHandle;
  private inputs: (string | ContentPart[])[] = [];
  private listeners = new Set<(status: SchedulerStatus) => void>();
  private controller?: AbortController;
  private active = false;
  private scheduled = false;
  private delivery: BackgroundDelivery;
  private unsubscribe: () => void;
  private epoch = 0;
  lastError?: Error;
  readonly counters = { runCalls: 0, failures: 0 };
  constructor(private deps: SchedulerDeps) {
    if(deps.runtime.store) this.state="recovering";
    this.delivery = new BackgroundDelivery(deps.session, deps.runtime, deps.save);
    this.unsubscribe = deps.runtime.subscribe(() => {
      if(deps.runtime.fault){this.pause();this.lastError=deps.runtime.fault;deps.notice?.(`[持久化失败，已暂停] ${this.lastError.message}`);}
      this.leaveEmptyWait(); this.notify(); this.schedule();
    });
  }
  recover() {
    this.state="recovering";
    const b=this.deps.runtime.store?.background();
    if(!b) {this.state="idle";this.notify();return;}
    const unsafe=this.deps.runtime.snapshots().some(s=>s.status==="unknown"||s.status==="interrupted") || !!this.deps.runtime.store?.unresolved().length;
    if(b.state==="waiting" && b.wait && !unsafe) {
      this.wait=b.wait;
      try {this.deps.runtime.ready(b.wait);this.state="waiting";this.deps.runtime.activate(b.wait);}
      catch(error){this.state="paused";this.deps.notice?.(`[等待恢复失败] ${String(error)}`);}
    } else if(b.state==="waiting" && !b.wait && !unsafe && this.deps.runtime.awaited().length) this.state="waiting";
    else this.state=b.state==="paused"||b.state==="running"||unsafe||this.deps.runtime.events().length?"paused":"idle";
    if(this.state==="paused") {this.wait??=b.wait;this.release();this.deps.runtime.setState("paused",true);this.deps.notice?.("[恢复已暂停] 请查看任务和未决操作后明确继续。\n");}
    this.notify();this.schedule();
  }
  status(): SchedulerStatus {
    const runningTasks = this.deps.runtime.running().length;
    return { state: this.state, waiting: this.state === "waiting" ? { count: this.deps.runtime.awaited().length } : undefined, runningTasks };
  }
  subscribe(cb: (status: SchedulerStatus) => void) { this.listeners.add(cb); cb(this.status()); return () => { this.listeners.delete(cb); }; }
  private notify() { for (const cb of this.listeners) cb(this.status()); }
  private release() { if (this.wait) this.deps.runtime.release(this.wait); this.wait = undefined; }
  /** 按事件等待时,任务没了又没有待投递事件(如被重置),回到 idle,不能一直挂在 waiting。 */
  private leaveEmptyWait() {
    if (this.active || this.state !== "waiting" || this.wait) return;
    if (this.deps.runtime.awaited().length || this.deps.runtime.events().length) return;
    this.state = "idle";
    try { this.deps.runtime.setState("idle", true); } catch (error) { this.lastError = error as Error; }
  }
  hasQueued(text: string) { return this.inputs.includes(text); }
  queuedCount() { return this.inputs.length; }
  /** 取消还没进入模型请求的追加输入,不打断正在运行的回合。返回取消条数。 */
  cancelQueued() { const n = this.inputs.length; this.inputs = []; if (n) this.notify(); return n; }
  submit(text: string | ContentPart[]) {
    if (this.state === "closed") return;
    this.inputs.push(text); this.lastError = undefined;
    this.release();
    // 用户输入解除按事件等待:同步清掉 runtime 的 waiting,避免下一轮开始前的保存仍记成在等。
    if (this.state === "waiting") this.deps.runtime.setState("idle");
    if (!this.active || this.state === "paused") this.state = "idle";
    this.schedule();
  }
  pause(persist = true) {
    if (this.state === "closed") return;
    this.state = "paused"; this.inputs = []; this.release(); this.controller?.abort();
    this.deps.runtime.setState("paused");
    if(persist) {try {this.deps.runtime.setState("paused",true);} catch(error) {this.lastError=error as Error;this.deps.notice?.(`[暂停未能保存] ${this.lastError.message}`);}}
    this.notify();
  }
  reset() { this.pause(); this.epoch++; if(!this.deps.runtime.store)this.deps.runtime.reset(); this.delivery.reset(); this.lastError = undefined; this.state = "idle"; this.notify(); }
  close() {
    if (this.state === "closed") return;
    this.controller?.abort(); this.inputs=[]; this.state = "closed"; this.unsubscribe(); this.deps.runtime.dispose(); this.notify();
    if (!this.active) this.listeners.clear();
  }
  private canRun() {
    if (this.state === "paused" || this.state === "closed" || this.state === "recovering") return false;
    if(this.deps.runtime.fault) return true;
    if (this.inputs.length) return true;
    if (this.wait) return this.deps.runtime.ready(this.wait);
    return this.deps.runtime.events().length > 0 && !this.deps.runtime.batchPending();
  }
  private schedule() {
    if (this.active || this.scheduled || !this.canRun()) return;
    this.scheduled = true;
    this.deps.runtime.counters.wakesScheduled++;
    this.deps.runtime.record("wake_scheduled", { reason: this.inputs.length ? "user" : this.state === "waiting" ? "wait_ready" : "event", count: this.deps.runtime.events().length });
    queueMicrotask(() => { this.scheduled = false; void this.pump(); this.notify(); });
  }
  private async boundary(mode?: "peek"): Promise<boolean> {
    if (this.state === "paused" || this.state === "closed" || this.controller?.signal.aborted) return false;
    if (mode === "peek") return this.inputs.length > 0 || (this.deps.runtime.events().length > 0 && !this.deps.runtime.batchPending());
    const historyEnd = this.deps.session.messages.length;
    let accepted = false;
    while (this.inputs.length) {
      const input = this.inputs.shift()!;
      accepted = (await this.deps.user(input)) !== false || accepted;
      if (this.controller?.signal.aborted) return false;
    }
    const events = this.deps.runtime.events();
    // 同一边界内，先给模型后台资料，再给它这批真人指令。保留已闭合的工具调用和回执。
    if (events.length) await this.delivery.deliver(events, historyEnd);
    if (accepted && !events.length) await this.deps.save();
    return accepted || events.length > 0;
  }
  private async run() {
    this.counters.runCalls++;
    return this.deps.run(this.controller!.signal, (mode) => this.boundary(mode));
  }
  private async pump() {
    if (this.active || !this.canRun()) return;
    if(!this.inputs.length && (this.deps.runtime.snapshots().some(s=>s.status==="unknown"||s.status==="interrupted") || this.deps.runtime.store?.unresolved().length)) {
      this.pause(); this.deps.notice?.("[恢复需核实] 后台执行或工具结果不确定，请用 /recovery 查看。\n");return;
    }
    this.active = true;
    const epoch = this.epoch;
    this.release(); this.state = "running";
    this.controller = new AbortController(); this.notify();
    try {
      if(this.deps.runtime.fault)throw this.deps.runtime.fault;
      this.deps.runtime.setState("running");
      const work = await this.boundary();
      const result = this.controller.signal.aborted ? { kind: "interrupted" as const, reason: "user" as const } : !work ? { kind: "completed" as const } : await this.run();
      if (epoch !== this.epoch || this.status().state === "closed" || this.status().state === "paused") return;
      if (result.kind === "failed") throw result.error;
      if (result.kind === "interrupted") this.state = this.inputs.length ? "idle" : "paused";
      else {
        this.state = "idle";this.deps.runtime.setState("idle",true);
        const running = this.deps.runtime.awaited(); // 常驻服务不等
        // 回合结束仍有后台任务在跑:按事件等待,不列举目标;任一任务进入终态(收件箱有事件)即唤醒。
        // 交互与 headless 一致;用户输入/Esc 会释放。
        if (running.length && !this.inputs.length && (!this.deps.runtime.events().length || this.deps.runtime.batchPending())) {
          this.deps.runtime.setState("waiting", true);
          await this.deps.save();
          if (epoch !== this.epoch || this.status().state === "paused" || this.status().state === "closed") return;
          this.state = "waiting";
        }
      }
    } catch (error) {
      if (epoch !== this.epoch || this.status().state === "closed") return;
      this.counters.failures++;
      this.release(); this.lastError = error instanceof Error ? error : new Error(String(error));
      if (this.status().state !== "closed") { this.state = "paused"; try {this.deps.runtime.setState("paused",true);}catch{} this.deps.notice?.(`[会话已暂停] ${this.lastError.message}`); }
    } finally {
      this.active = false; this.controller = undefined; this.leaveEmptyWait(); this.schedule(); this.notify();
      if (this.status().state === "closed") this.listeners.clear();
    }
  }
  /** Resolves when the current turn yields (including waiting), without consuming events. */
  async settled() {
    await Promise.resolve();
    if (!this.active && !this.scheduled) return;
    await new Promise<void>((resolve) => {
      const cb = () => { if (!this.active && !this.scheduled) { this.listeners.delete(cb); resolve(); } };
      this.listeners.add(cb); cb();
    });
  }
  /** CLI liveness: no polling, and no orphan readLine promises. */
  async finished() {
    await Promise.resolve();
    await new Promise<void>((resolve) => {
      const cb = () => {
        if (this.active || this.scheduled) return;
        if (this.state === "closed" || this.state === "paused" || (this.state !== "waiting" && !this.inputs.length && !this.deps.runtime.events().length)) {
          this.listeners.delete(cb); resolve();
        }
      };
      this.listeners.add(cb); cb();
    });
  }
}
