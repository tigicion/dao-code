import { createConnection, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { BackgroundStore } from "../session/background_store.js";
import { identityAlive, type ProcessIdentity } from "../session/process_identity.js";
import { t } from "../i18n/i18n.js";
import { durableJson } from "../session/durable_file.js";
import { sandboxSpawn } from "./sandbox.js";
import { scrubbedEnv } from "./safe_env.js";
import type { ExecutionSnapshot, ExecutionEvent } from "../agent/background_types.js";
import type { RunnerManifest, RunnerState } from "./shell_runner.js";
function runnerEndpoint(runId: string): string {
    // TMPDIR can be inherited from another user (e.g. root's private macOS temp).
    // Keep the socket below macOS's 104-byte sockaddr_un limit, including NUL.
    for (const dir of new Set([tmpdir(), "/tmp"])) {
        const endpoint = path.join(dir, `dao-${runId}.sock`);
        if (Buffer.byteLength(endpoint) >= 104) continue;
        try {
            if (!statSync(dir).isDirectory()) continue;
            accessSync(dir, constants.W_OK | constants.X_OK);
            return endpoint;
        } catch { /* Try the system temp directory before starting a runner. */ }
    }
    throw new Error("没有可用的 runner 临时目录；请检查 TMPDIR 和 /tmp 的访问权限。");
}
export class ManagedShell {
    private socket?: Socket;
    private watcher?: FSWatcher;
    private ended = false;
    private retries = 0;
    private retryTimer?: ReturnType<typeof setTimeout>;
    /** 已向 runner 发出启动请求;此前失败可确定命令没执行。 */
    private startRequested = false;
    state?: RunnerState;
    constructor(readonly store: BackgroundStore, readonly snapshot: ExecutionSnapshot, private emit: (event: ExecutionEvent) => void) { }
    get dir() { return this.snapshot.runnerDir!; }
    private readState(file: string): RunnerState | undefined {
        if (!existsSync(path.join(this.dir, file)))
            return;
        const state = JSON.parse(readFileSync(path.join(this.dir, file), "utf8")) as RunnerState;
        if (state.snapshot?.runId !== this.snapshot.runId || state.snapshot.taskId !== this.snapshot.taskId)
            throw new Error("runner 收据执行身份不匹配。");
        if (file === "terminal.json") {
            if (!["completed", "failed", "canceled"].includes(state.snapshot.status))
                throw new Error("终态收据缺少可信终态。");
            for (const name of ["stdout.log", "stderr.log"])
                if (!existsSync(path.join(this.dir, name)))
                    throw new Error(`结果附件缺失：${name}`);
        }
        return state;
    }
    private accept(state: RunnerState) {
        if (this.ended)
            return;
        this.state = state;
        Object.assign(this.snapshot, state.snapshot);
        const terminal = ["completed", "failed", "canceled"].includes(state.snapshot.status);
        this.emit({ type: terminal ? state.snapshot.status as "completed" | "failed" | "canceled" : "progress", snapshot: { ...state.snapshot }, eventId: terminal ? `${state.snapshot.runId}:terminal` : undefined });
        if (terminal) {
            this.ended = true;
            this.disconnect();
        }
    }
    private terminal() { const receipt = this.readState("terminal.json"); if (receipt)
        this.accept(receipt); return !!receipt; }
    private request(action: string) {
        this.socket?.write(JSON.stringify({ action, token: readFileSync(path.join(this.dir, "capability"), "utf8"), runId: this.snapshot.runId }) + "\n");
    }
    async connect(start = false): Promise<void> {
        if (this.terminal())
            return;
        const manifest = JSON.parse(readFileSync(path.join(this.dir, "manifest.json"), "utf8")) as RunnerManifest;
        if (manifest.runId !== this.snapshot.runId || manifest.sessionId !== this.store.sessionId)
            throw new Error("runner 清单身份不匹配。");
        const state = this.readState("runner-state.json");
        if (!state || !identityAlive(state.identity))
            throw new Error("runner 不存在，执行结果需核实。");
        this.watcher ??= watch(this.dir, () => { try {
            this.terminal();
        }
        catch (error) {
            this.unknown(error);
        } });
        this.watcher.on("error", error => this.unknown(error));
        await new Promise<void>((resolve, reject) => {
            const socket = createConnection(manifest.endpoint);
            this.socket = socket;
            let buf = "", ready = false;
            const timer = setTimeout(() => { socket.destroy(); reject(new Error("runner 连接超时。")); }, 3000);
            socket.on("error", e => { if (!ready)
                reject(e); });
            socket.on("connect", () => this.request("subscribe"));
            socket.on("data", d => {
                buf += d.toString();
                for (let i; (i = buf.indexOf("\n")) >= 0;) {
                    const raw = buf.slice(0, i);
                    buf = buf.slice(i + 1);
                    try {
                        const next = JSON.parse(raw);
                        if (next.error)
                            throw new Error(next.error);
                        if (next.snapshot?.runId !== this.snapshot.runId)
                            throw new Error("runner 握手不匹配。");
                        if (start && !next.started) {
                            this.startRequested = true;
                            this.request("start");
                            continue;
                        }
                        if (!next.started && !["completed", "failed", "canceled"].includes(next.snapshot.status))
                            throw new Error("启动握手未完成，未自动重复启动，请核实。");
                        this.accept(next);
                        ready = true;
                        clearTimeout(timer);
                        resolve();
                    }
                    catch (error) {
                        clearTimeout(timer);
                        socket.destroy();
                        reject(error);
                    }
                }
            });
            socket.on("close", () => {
                clearTimeout(timer);
                if(!ready) {
                    if(this.state && ["completed","failed","canceled"].includes(this.state.snapshot.status))resolve();
                    else reject(new Error("runner 握手中断。"));
                } else if(!this.ended)this.reconnect();
            });
        });
    }
    private reconnect() {
        if (this.ended)
            return;
        try {
            if (this.terminal())
                return;
        }
        catch (error) {
            this.unknown(error);
            return;
        }
        if (this.retries++ >= 3) {
            this.unknown(new Error("runner 断开，已停止自动重连。"));
            return;
        }
        this.retryTimer = setTimeout(() => { void this.connect().catch(() => this.reconnect()); }, 250 * 2 ** this.retries);
    }
    private unknown(error: unknown) {
        this.snapshot.status = "unknown";
        this.snapshot.result = String(error);
        this.emit({ type: "unknown", snapshot: { ...this.snapshot }, requiresAttention: true, eventId: `${this.snapshot.runId}:recovery-unknown` });
        this.disconnect();
    }
    /**
     * 停止:先核实 runner 仍是当初那个进程(pid + 启动时间),再向它发 SIGTERM,由它停掉整个进程组并写终态收据。
     * runner 已不在但命令进程还活着(runner 被强杀不影响子进程组):核实子进程身份后直接停它的进程组。
     * 已在停止中的不再发信号。
     */
    cancel() {
        if (this.ended || this.snapshot.status === "canceling")
            return;
        const state = this.readState("runner-state.json");
        if (state && identityAlive(state.identity)) {
            this.markCanceling();
            process.kill(state.identity.pid, "SIGTERM");
            return;
        }
        if (this.terminal())
            return;
        const child = state?.childIdentity;
        if (child && identityAlive(child)) {
            this.markCanceling();
            process.kill(-child.pid, "SIGTERM");
            this.awaitChildExit(child, Date.now());
            return;
        }
        const error = new Error(t("bg.runnerGone", this.snapshot.taskId));
        this.unknown(error);
        throw error;
    }
    private markCanceling() {
        this.snapshot.status = "canceling";
        this.store.saveRun(this.snapshot);
    }
    /** 没有 runner 写收据:轮询子进程身份,确认退出后上报 canceled;5 秒后补 SIGKILL,10 秒仍在按未知上报。 */
    private awaitChildExit(child: ProcessIdentity, since: number) {
        if (this.ended)
            return;
        if (!identityAlive(child)) {
            this.snapshot.status = "canceled";
            this.snapshot.result = t("bg.canceledWithoutRunner");
            this.emit({ type: "canceled", snapshot: { ...this.snapshot }, eventId: `${this.snapshot.runId}:terminal` });
            this.disconnect();
            return;
        }
        const elapsed = Date.now() - since;
        if (elapsed > 10000) {
            this.unknown(new Error(t("bg.runnerGone", this.snapshot.taskId)));
            return;
        }
        if (elapsed > 5000)
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* 已退出 */ }
        this.retryTimer = setTimeout(() => this.awaitChildExit(child, since), 100);
    }
    disconnect() { this.ended = true; if (this.retryTimer)
        clearTimeout(this.retryTimer); this.socket?.destroy(); this.watcher?.close(); }
    static async start(store: BackgroundStore, command: string, cwd: string, emit: (event: ExecutionEvent) => void, opts: { service?: boolean } = {}): Promise<ManagedShell> {
        const runId = randomUUID(), taskId = `proc-${runId.slice(0, 8)}`;
        const dir = path.join(store.dir, "runs", runId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const snapshot: ExecutionSnapshot = { taskId, runId, kind: "shell", background: true, description: command, status: "running", runnerDir: dir, recovery: "runner", ...(opts.service ? { service: true } : {}) };
        const sb = sandboxSpawn(command, cwd);
        if (sb && "error" in sb)
            throw new Error(sb.error);
        const manifest: RunnerManifest = { sessionId: store.sessionId, taskId, runId, command, cwd, endpoint: runnerEndpoint(runId), spawnSpec: sb ?? undefined, ...(opts.service ? { service: true } : {}) };
        store.saveRun(snapshot);
        durableJson(path.join(dir, "manifest.json"), manifest);
        writeFileSync(path.join(dir, "capability"), randomUUID(), { mode: 0o600 });
        emit({ type: "started", snapshot });
        const managed = new ManagedShell(store, snapshot, emit);
        const startupLog = path.join(dir, "runner.log");
        try {
            const main = fileURLToPath(new URL("../index.js", import.meta.url));
            const source = main.replace(/\.js$/, ".ts");
            const isSource = existsSync(source) && !main.includes("$bunfs");
            const args = process.versions.bun && main.includes("$bunfs") ? [] : [...(isSource && !process.versions.bun ? ["--import", createRequire(import.meta.url).resolve("tsx")] : []), isSource ? source : main];
            const log = openSync(startupLog, "a", 0o600);
            let child;
            try {
                child = spawn(process.execPath, [...args, "--dao-shell-runner", dir], { cwd, detached: true, stdio: ["ignore", log, log], env: scrubbedEnv({ TMPDIR: path.dirname(manifest.endpoint) }) });
            } finally {
                closeSync(log);
            }
            child.unref();
            await new Promise<void>((resolve, reject) => {
                let finished = false;
                const watcher = watch(dir, () => { if (existsSync(path.join(dir, "runner-state.json")))
                    finish(); });
                const timer = setTimeout(() => finish(new Error("runner 启动超时，未重复执行。")), 10000);
                const finish = (error?: Error) => {
                    if (finished) return;
                    finished = true;
                    clearTimeout(timer);
                    watcher.close();
                    if (error) reject(error);
                    else resolve();
                };
                child.once("error", finish);
                child.once("exit", (code, signal) => { if (!existsSync(path.join(dir, "runner-state.json")))
                    finish(new Error(`runner 启动失败（exit=${code}, signal=${signal}）。`)); });
                if (existsSync(path.join(dir, "runner-state.json")))
                    finish();
            });
            await managed.connect(true);
            return managed;
        }
        catch (error) {
            if(managed.state && ["completed","failed","canceled"].includes(managed.state.snapshot.status))return managed;
            const failure = new Error(`${error instanceof Error ? error.message : String(error)} 启动日志：${startupLog}`, { cause: error });
            // runner 收到启动请求前不会执行命令;请求一旦可能已发出,只能按结果未知处理。
            if (!managed.startRequested) {
                snapshot.status = "failed";
                snapshot.result = `命令未执行：${failure.message}`;
                store.saveRun(snapshot);
                emit({ type: "failed", snapshot: { ...snapshot }, eventId: `${runId}:terminal` });
                managed.disconnect();
                throw new Error(snapshot.result, { cause: error });
            }
            managed.unknown(failure);
            throw failure;
        }
    }
}
