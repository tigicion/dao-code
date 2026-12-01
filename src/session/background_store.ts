import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { durableJson } from "./durable_file.js";
import { identityAlive, processIdentity, type ProcessIdentity } from "./process_identity.js";
import { isTerminal, type BackgroundEvent, type ExecutionSnapshot, type WaitHandle } from "../agent/background_types.js";
import type { ChatMessage } from "../client/types.js";
export interface BackgroundCheckpoint {
    sessionId: string;
    state: "idle" | "running" | "waiting" | "paused";
    wait?: WaitHandle;
    runs: ExecutionSnapshot[];
    events: BackgroundEvent[];
    seq: number;
    consumed: string[];
}
export interface AgentRecord {
    taskId: string;
    runId: string;
    messages: ChatMessage[];
    metadata: Record<string, unknown>;
}
/** background.json:后台执行记录。tasks 是各次运行的最新快照;events 是还没交给模型的事件。 */
interface BackgroundFile {
    state?: BackgroundCheckpoint["state"];
    wait?: WaitHandle;
    seq: number;
    tasks: ExecutionSnapshot[];
    events: BackgroundEvent[];
    /** 已交给模型的事件 id:重连 runner 时同一终态收据会再到一次,靠它去重。 */
    delivered: string[];
    agents: AgentRecord[];
}
const MAX_FINISHED = 200, MAX_DELIVERED = 1000;
type Identities = { current: () => ProcessIdentity; alive: (identity: ProcessIdentity) => boolean };
/** 一个会话同一时刻只由一个 dao 进程驱动:owner.lock 记录持有者的进程身份(pid + 启动时间),持有者已不在才可接管。 */
function acquireLock(file: string, identities: Identities) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const fd = openSync(file, "wx", 0o600);
            try { writeSync(fd, JSON.stringify(identities.current())); } finally { closeSync(fd); }
            return;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                throw error;
        }
        let prior: ProcessIdentity | undefined;
        try { prior = JSON.parse(readFileSync(file, "utf8")) as ProcessIdentity; } catch { /* 空或残缺:按已失效处理 */ }
        if (prior && identities.alive(prior))
            throw new Error(`会话已由进程 ${prior.pid} 使用，不能并发恢复。`);
        try { unlinkSync(file); } catch { /* 另一进程已先清掉 */ }
    }
    throw new Error("无法取得会话锁。");
}
/** 后台执行记录(运行/事件/子代理消息),存会话目录的 background.json;会话消息只在 state.json。 */
export class BackgroundStore {
    private data: BackgroundFile;
    private closed = false;
    private readonly file: string;
    private readonly lockFile: string;
    private readonly owner: ProcessIdentity;
    constructor(readonly dir: string, readonly sessionId: string, identities: Identities = { current: () => processIdentity()!, alive: identityAlive }) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.file = path.join(dir, "background.json");
        this.lockFile = path.join(dir, "owner.lock");
        this.owner = identities.current();
        acquireLock(this.lockFile, { ...identities, current: () => this.owner });
        // 持锁后清掉上次写到一半被杀留下的临时文件(state.json 与 background.json 的)。
        for (const name of readdirSync(dir))
            if ((name.startsWith("background.json.") || name.startsWith("state.json.")) && name.endsWith(".tmp"))
                try { unlinkSync(path.join(dir, name)); } catch { /* 忽略 */ }
        try {
            // 只有 session.db 的旧会话没有这个文件:后台状态按空处理,不迁移。
            this.data = existsSync(this.file)
                ? { seq: 0, tasks: [], events: [], delivered: [], agents: [], ...JSON.parse(readFileSync(this.file, "utf8")) as Partial<BackgroundFile> }
                : { seq: 0, tasks: [], events: [], delivered: [], agents: [] };
        }
        catch (error) {
            this.releaseLock();
            throw new Error(`后台记录 ${this.file} 无法读取：${(error as Error).message}`, { cause: error });
        }
    }
    /** 改动先落盘再生效:写失败时内存里仍是上一份,调用方看到的状态和磁盘一致。 */
    private commit(change: (next: BackgroundFile) => void) {
        if (this.closed)
            throw new Error("会话存储已关闭。");
        const next: BackgroundFile = { ...this.data, tasks: [...this.data.tasks], events: [...this.data.events], delivered: [...this.data.delivered], agents: [...this.data.agents] };
        change(next);
        const pinned = new Set(next.events.map(e => e.snapshot.runId));
        const finished = next.tasks.filter(t => isTerminal(t.status) && !pinned.has(t.runId));
        const dropped = new Set(finished.slice(0, Math.max(0, finished.length - MAX_FINISHED)).map(t => t.runId));
        if (dropped.size) {
            next.tasks = next.tasks.filter(t => !dropped.has(t.runId));
            next.agents = next.agents.filter(a => !dropped.has(a.runId));
        }
        next.delivered = next.delivered.slice(-MAX_DELIVERED);
        durableJson(this.file, next);
        this.data = next;
    }
    background(): Pick<BackgroundCheckpoint, "state" | "wait"> | undefined {
        return this.data.state ? { state: this.data.state, wait: this.data.wait } : undefined;
    }
    /** 落后台检查点,并把已交给模型的事件标为已送达。 */
    saveBackground(background: BackgroundCheckpoint) {
        this.commit(next => {
            const consumed = new Set(background.consumed);
            next.events = next.events.filter(e => !consumed.has(e.eventId));
            next.delivered.push(...[...consumed].filter(id => !next.delivered.includes(id)));
            next.state = background.state;
            next.wait = background.wait;
        });
    }
    setState(state: BackgroundCheckpoint["state"]) {
        this.commit(next => { next.state = state; if (state !== "waiting") next.wait = undefined; });
    }
    saveRun(run: ExecutionSnapshot) {
        this.commit(next => putRun(next, run));
    }
    runs(): ExecutionSnapshot[] { return [...this.data.tasks]; }
    /** 记下事件(同 eventId 只记一次)并更新其运行快照;返回带序号的事件。 */
    event(event: BackgroundEvent): BackgroundEvent {
        let stored = event;
        this.commit(next => {
            putRun(next, event.snapshot);
            const existing = next.events.find(e => e.eventId === event.eventId);
            if (existing)
                stored = existing;
            else if (!next.delivered.includes(event.eventId)) {
                stored = { ...event, seq: ++next.seq };
                next.events.push(stored);
            }
        });
        return stored;
    }
    pendingEvents(): BackgroundEvent[] { return [...this.data.events].sort((a, b) => a.seq - b.seq); }
    delivered(id: string) { return this.data.delivered.includes(id); }
    saveAgent(record: AgentRecord) {
        this.commit(next => {
            const i = next.agents.findIndex(a => a.runId === record.runId);
            if (i >= 0) next.agents[i] = record; else next.agents.push(record);
        });
    }
    agents(): AgentRecord[] { return [...this.data.agents]; }
    private releaseLock() {
        try {
            const holder = JSON.parse(readFileSync(this.lockFile, "utf8")) as ProcessIdentity;
            if (holder.pid === this.owner.pid && holder.start === this.owner.start)
                unlinkSync(this.lockFile);
        }
        catch { /* 锁已不在或已被接管 */ }
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.releaseLock();
    }
}
function putRun(next: BackgroundFile, run: ExecutionSnapshot) {
    const i = next.tasks.findIndex(t => t.runId === run.runId);
    if (i >= 0) next.tasks[i] = { ...run }; else next.tasks.push({ ...run });
}
