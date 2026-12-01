import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, statfsSync } from "node:fs";
import path from "node:path";
import { openSqlite, transaction, type SqlDatabase } from "./sqlite.js";
import { identityAlive, processIdentity, type ProcessIdentity } from "./process_identity.js";
import type { BackgroundEvent, ExecutionSnapshot, WaitHandle } from "../agent/background_types.js";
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
type Owner = {
    instanceId: string;
    identity: ProcessIdentity;
    epoch: number;
};
const SCHEMA_VERSION = 2;
const decode = <T>(row: unknown): T | undefined => row ? JSON.parse((row as {
    json: string;
}).json) as T : undefined;
/** 后台执行记录(运行/事件/子代理消息)与会话所有权;会话消息只在 state.json。 */
export class DurableStore {
    readonly instanceId = randomUUID();
    readonly db: SqlDatabase;
    readonly epoch: number;
    private closed = false;
    private inTransaction = false;
    constructor(readonly dir: string, readonly sessionId: string, readonly cwd: string, private identities = { current: () => processIdentity()!, alive: identityAlive }) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir,0o700);
        // Network file systems cannot provide this design's same-host WAL/ownership guarantees.
        if ([0x6969, 0xff534d42, 0x517b].includes(Number(statfsSync(dir).type)))
            throw new Error("持久后台恢复不支持网络文件系统。");
        this.db = openSqlite(path.join(dir, "session.db"));
        try {
            const originalVersion = (this.db.prepare("PRAGMA user_version").get() as {
                user_version: number;
            }).user_version;
            if (originalVersion !== 0 && originalVersion !== SCHEMA_VERSION)
                throw new Error(`不支持的会话存储版本 ${originalVersion}，未修改原数据。`);
            this.db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
            if ((this.db.prepare("PRAGMA journal_mode").get() as {
                journal_mode: string;
            }).journal_mode !== "wal" ||
                (this.db.prepare("PRAGMA synchronous").get() as {
                    synchronous: number;
                }).synchronous !== 2)
                throw new Error("SQLite 持久配置未生效。");
            const version = (this.db.prepare("PRAGMA user_version").get() as {
                user_version: number;
            }).user_version;
            if (version !== 0 && version !== SCHEMA_VERSION)
                throw new Error(`不支持的会话存储版本 ${version}，未修改原数据。`);
            this.db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, json TEXT NOT NULL, delivered INTEGER);
        CREATE TABLE IF NOT EXISTS agents (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, json TEXT NOT NULL);
        PRAGMA user_version=2;`);
            const owner = transaction(this.db, () => {
                const existing = this.readMeta<{
                    sessionId: string;
                    cwd: string;
                }>("identity");
                const canonical = realpathSync(cwd);
                if (existing && (existing.sessionId !== sessionId || existing.cwd !== canonical))
                    throw new Error("会话身份或工作目录不匹配。");
                const prior = this.readMeta<Owner | null>("owner");
                if (prior && identities.alive(prior.identity))
                    throw new Error(`会话已由进程 ${prior.identity.pid} 使用，不能并发恢复。`);
                const epoch = (this.readMeta<number>("epoch") ?? 0) + 1;
                const next = { instanceId: this.instanceId, identity: identities.current(), epoch };
                this.putMeta("identity", { sessionId, cwd: canonical });
                this.putMeta("owner", next);
                this.putMeta("epoch", epoch);
                return next;
            });
            this.epoch = owner.epoch;
            chmodSync(path.join(dir, "session.db"), 0o600);
        }
        catch (error) {
            this.db.close();
            throw error;
        }
    }
    readMeta<T>(key: string): T | undefined { return decode<T>(this.db.prepare("SELECT json FROM meta WHERE key=?").get(key)); }
    private putMeta(key: string, value: unknown) { this.db.prepare("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(key, JSON.stringify(value)); }
    assertOwner() {
        if (this.closed)
            throw new Error("会话存储已关闭。");
        const owner = this.readMeta<Owner | null>("owner");
        if (!owner || owner.instanceId !== this.instanceId || owner.epoch !== this.epoch)
            throw new Error("会话所有权已失效，停止执行。");
    }
    atomic<T>(fn: () => T): T {
        if (this.inTransaction) {
            this.assertOwner();
            return fn();
        }
        return transaction(this.db, () => {
            this.assertOwner();
            this.inTransaction = true;
            try {
                return fn();
            }
            finally {
                this.inTransaction = false;
            }
        });
    }
    background() { return this.readMeta<BackgroundCheckpoint>("background"); }
    /** 落后台检查点,并把已交给模型的事件标为已送达。 */
    saveBackground(background: BackgroundCheckpoint) {
        this.atomic(() => {
            const revision = (this.readMeta<number>("revision") ?? 0) + 1;
            for (const id of background.consumed)
                this.db.prepare("UPDATE events SET delivered=? WHERE id=? AND delivered IS NULL").run(revision, id);
            this.putMeta("background", { ...background, consumed: [], events: background.events.filter(e => !background.consumed.includes(e.eventId)) });
            this.putMeta("revision", revision);
        });
    }
    setState(state: BackgroundCheckpoint["state"]) {
        this.atomic(() => {
            const b = this.background();
            if (b)
                this.putMeta("background", { ...b, state, ...(state !== "waiting" ? { wait: undefined } : {}) });
        });
    }
    saveRun(run: ExecutionSnapshot) {
        this.atomic(() => this.db.prepare("INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json").run(run.runId, JSON.stringify(run)));
    }
    runs(): ExecutionSnapshot[] { return this.db.prepare("SELECT json FROM runs ORDER BY rowid").all().map(r => decode<ExecutionSnapshot>(r)!); }
    event(event: BackgroundEvent): BackgroundEvent {
        return this.atomic(() => {
            this.saveRun(event.snapshot);
            this.db.prepare("INSERT INTO events(id,json) VALUES (?,?) ON CONFLICT(id) DO NOTHING").run(event.eventId, JSON.stringify(event));
            const row = this.db.prepare("SELECT seq,json FROM events WHERE id=?").get(event.eventId) as {
                seq: number;
                json: string;
            };
            return { ...JSON.parse(row.json), seq: Number(row.seq) };
        });
    }
    pendingEvents(): BackgroundEvent[] {
        return this.db.prepare("SELECT seq,json FROM events WHERE delivered IS NULL ORDER BY seq").all().map(r => ({ ...decode<BackgroundEvent>(r)!, seq: Number((r as {
                seq: number;
            }).seq) }));
    }
    delivered(id: string) { return !!this.db.prepare("SELECT id FROM events WHERE id=? AND delivered IS NOT NULL").get(id); }
    setLaunch(runId: string, data: Record<string, unknown>) { this.atomic(() => this.putMeta(`launch:${runId}`, { ...this.launch<Record<string, unknown>>(runId), ...data })); }
    launch<T>(runId: string) { return this.readMeta<T>(`launch:${runId}`); }
    saveAgent(record: AgentRecord) { this.atomic(() => this.db.prepare("INSERT INTO agents VALUES (?,?,?) ON CONFLICT(run_id) DO UPDATE SET json=excluded.json").run(record.runId, record.taskId, JSON.stringify(record))); }
    agents(): AgentRecord[] { return this.db.prepare("SELECT json FROM agents ORDER BY rowid").all().map(r => decode<AgentRecord>(r)!); }
    close() {
        if (this.closed)
            return;
        try {
            this.atomic(() => this.putMeta("owner", null));
        }
        finally {
            this.closed = true;
            this.db.close();
        }
    }
}
