import { describe, it, expect, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackgroundStore } from "../session/background_store.js";
import { spawn } from "node:child_process";
import { processIdentity } from "../session/process_identity.js";
import { ManagedShell } from "./managed_shell.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import { recoverBackground } from "../session/recovery.js";
import { createTaskManager } from "../agent/tasks.js";
import { processManager } from "./process_manager.js";
import type { ExecutionEvent } from "../agent/background_types.js";
const roots: string[] = [], stores: BackgroundStore[] = [], shells: ManagedShell[] = [];
function open(dir = mkdtempSync(path.join(tmpdir(), "dao-runner-test-"))) { if (!roots.includes(dir))
    roots.push(dir); const store = new BackgroundStore(dir, "test"); stores.push(store); return store; }
function nextEvent() { let resolve!: (e: ExecutionEvent) => void; const promise = new Promise<ExecutionEvent>(r => resolve = r); return { promise, emit: (e: ExecutionEvent) => { if (["completed", "failed", "canceled", "unknown"].includes(e.type))
        resolve(e); } }; }
afterEach(() => { vi.unstubAllEnvs(); processManager.detach(); for (const s of shells.splice(0)) {
    try {
        s.cancel();
    }
    catch { }
    s.disconnect();
} for (const s of stores.splice(0))
    try {
        s.close();
    }
    catch { } for (const d of roots.splice(0))
    rmSync(d, { recursive: true, force: true }); });
describe("managed shell durable boundaries (real processes)", () => {
    it.each(["missing", "file", "inaccessible", "long"])("runs exactly once with a %s TMPDIR", async kind => {
        const store = open(), done = nextEvent();
        const badTemp = path.join(store.dir, kind === "long" ? "x".repeat(100) : "bad-temp");
        if (kind === "file") writeFileSync(badTemp, "not a directory");
        else if (kind !== "missing") mkdirSync(badTemp);
        if (kind === "inaccessible") chmodSync(badTemp, 0o000);
        vi.stubEnv("TMPDIR", badTemp);
        try {
            const shell = await ManagedShell.start(store, "printf once >> starts; printf '%s' \"$TMPDIR\"", store.dir, done.emit);
            shells.push(shell);
            expect((await done.promise).type).toBe("completed");
            const manifest = JSON.parse(readFileSync(path.join(shell.dir, "manifest.json"), "utf8"));
            expect(path.dirname(manifest.endpoint)).toBe("/tmp");
            expect(readFileSync(path.join(shell.dir, "stdout.log"), "utf8")).toBe("/tmp");
            expect(readFileSync(path.join(store.dir, "starts"), "utf8")).toBe("once");
        } finally {
            if (kind === "inaccessible") chmodSync(badTemp, 0o700);
        }
    }, 15000);
    it("records a spawn error before the start request as failed", async () => {
        const store = open(), runtime = new BackgroundRuntime();
        runtime.bind(store);
        await expect(ManagedShell.start(store, "printf never", path.join(store.dir, "missing-cwd"),
            event => runtime.publish(event))).rejects.toThrow(/命令未执行.*ENOENT/);
        expect(store.runs()[0]?.status).toBe("failed");
        expect(runtime.events().map(event => event.type)).toEqual(["failed"]);
        runtime.dispose();
    });
    it("preserves runner crash diagnostics and the known failure across recovery", async () => {
        const store = open(), runtime = new BackgroundRuntime();
        runtime.bind(store);
        const preload = path.join(store.dir, "crash.cjs");
        writeFileSync(preload, "console.error('runner bootstrap failure'); process.exit(23)");
        vi.stubEnv("NODE_OPTIONS", `--require=${JSON.stringify(preload)}`);
        await expect(ManagedShell.start(store, "printf once > starts", store.dir,
            event => runtime.publish(event))).rejects.toThrow(/命令未执行.*exit=23.*runner\.log/);
        const failed = store.runs()[0]!;
        expect(failed.status).toBe("failed");
        expect(readFileSync(path.join(failed.runnerDir!, "runner.log"), "utf8")).toContain("runner bootstrap failure");
        expect(existsSync(path.join(store.dir, "starts"))).toBe(false);
        runtime.dispose();
        store.close();

        const restoredStore = open(store.dir), restored = new BackgroundRuntime([processManager]);
        await recoverBackground(restoredStore, restored, createTaskManager());
        expect(restored.snapshot(failed.taskId)?.status).toBe("failed");
        expect(restored.events().map(event => event.type)).toEqual(["failed"]);
        expect(existsSync(path.join(store.dir, "starts"))).toBe(false);
        restored.dispose();
    });
    it("imports a completion written while the owner was offline, then deduplicates", async () => {
        const store = open(), first = nextEvent();
        const shell = await ManagedShell.start(store, "sleep 0.3; printf offline", store.dir, first.emit);
        shells.push(shell);
        shell.disconnect();
        store.close();
        // Wait on the real receipt notification through a second authenticated connection.
        const next = open(store.dir), done = nextEvent();
        const observer = new ManagedShell(next, { ...shell.snapshot }, done.emit);
        shells.push(observer);
        await observer.connect();
        await done.promise;
        expect(readFileSync(path.join(shell.dir, "stdout.log"), "utf8")).toBe("offline");
        const runtime = new BackgroundRuntime([processManager]);
        await recoverBackground(next, runtime, createTaskManager());
        expect(runtime.events()).toHaveLength(1);
        await recoverBackground(next, runtime, createTaskManager());
        expect(runtime.events()).toHaveLength(1);
        runtime.dispose();
    }, 15000);
    it("常驻服务的 service 标记随执行记录持久化,重开后会话仍不等它", async () => {
        const store = open(), done = nextEvent();
        const shell = await ManagedShell.start(store, "sleep 30", store.dir, done.emit, { service: true });
        shells.push(shell);
        expect(shell.snapshot.service).toBe(true);
        // 等执行进程写回自己的状态(它会按 manifest 重建快照),标记仍在
        const stateFile = path.join(shell.dir, "runner-state.json");
        for (let i = 0; i < 100 && !existsSync(stateFile); i++) await new Promise((r) => setTimeout(r, 50));
        expect(JSON.parse(readFileSync(stateFile, "utf8")).snapshot.service).toBe(true);
        expect(store.runs().find((r) => r.runId === shell.snapshot.runId)?.service).toBe(true);
        const runtime = new BackgroundRuntime(); runtime.bind(store);
        expect(runtime.running().map((r) => r.taskId)).toEqual([shell.snapshot.taskId]);
        expect(runtime.awaited()).toEqual([]);
        shell.cancel(); await done.promise; runtime.dispose();
    }, 15000);
    it("persists cancellation and reports canceled only after real close", async () => {
        const store = open(), done = nextEvent();
        const shell = await ManagedShell.start(store, "sleep 30", store.dir, done.emit);
        shells.push(shell);
        shell.cancel();
        expect(store.runs()[0]?.status).toBe("canceling");
        const event = await done.promise;
        expect(event.type).toBe("canceled");
        expect(JSON.parse(readFileSync(path.join(shell.dir, "terminal.json"), "utf8")).snapshot.status).toBe("canceled");
    }, 15000);
    it("a missing result attachment becomes unknown and never triggers a second launch", async () => {
        const store = open(), done = nextEvent();
        const shell = await ManagedShell.start(store, "printf once >> starts", store.dir, done.emit);
        shells.push(shell);
        await done.promise;
        unlinkSync(path.join(shell.dir, "stdout.log"));
        const runtime = new BackgroundRuntime([processManager]);
        await recoverBackground(store, runtime, createTaskManager());
        expect(runtime.snapshot(shell.snapshot.taskId)?.status).toBe("unknown");
        expect(runtime.events()).toHaveLength(1);
        expect(readFileSync(path.join(store.dir, "starts"), "utf8")).toBe("once");
        runtime.dispose();
    }, 15000);
    it("rejects mismatched run identity before accepting a terminal receipt", async () => {
        const store = open(), done = nextEvent();
        const shell = await ManagedShell.start(store, "true", store.dir, done.emit);
        shells.push(shell);
        await done.promise;
        const receipt = JSON.parse(readFileSync(path.join(shell.dir, "terminal.json"), "utf8"));
        receipt.snapshot.runId = "other";
        writeFileSync(path.join(shell.dir, "terminal.json"), JSON.stringify(receipt));
        const other = new ManagedShell(store, { ...shell.snapshot }, () => { });
        shells.push(other);
        await expect(other.connect()).rejects.toThrow(/身份/);
    }, 15000);
    it("常驻服务在 dao 退出后存活,dao -c 后 JobStop 能按原 id 停止", async () => {
        const store = open();
        processManager.bindStore(store);
        const id = await processManager.startManaged("sleep 60", store.dir, { service: true });
        const runDir = store.runs()[0]!.runnerDir!;
        const stateFile = path.join(runDir, "runner-state.json");
        for (let i = 0; i < 100 && !JSON.parse(readFileSync(stateFile, "utf8")).childIdentity; i++) await new Promise(r => setTimeout(r, 50));
        const child = JSON.parse(readFileSync(stateFile, "utf8")).childIdentity;
        // 模拟 dao 退出:断开连接、释放会话锁
        processManager.detach(); store.close();
        await new Promise(r => setTimeout(r, 200));
        expect(processIdentity(child.pid)?.start).toBe(child.start);
        // dao -c:重开同一会话,恢复后台记录,按原 id 停止
        const next = open(store.dir), runtime = new BackgroundRuntime([processManager]);
        await recoverBackground(next, runtime, createTaskManager());
        expect(runtime.running().map(r => r.taskId)).toEqual([id]);
        const canceled = new Promise<void>(resolve => runtime.subscribe(() => { if (runtime.snapshot(id)?.status === "canceled") resolve(); }));
        processManager.kill(id);
        await canceled;
        expect(processIdentity(child.pid)).toBeNull();
        expect(next.runs()[0]?.status).toBe("canceled");
        runtime.dispose();
    }, 20000);
    it("连续两次停止:第二次不再发信号,runner 仍能写下终态收据", async () => {
        const store = open(), done = nextEvent();
        const shell = await ManagedShell.start(store, "sleep 30", store.dir, done.emit);
        shells.push(shell);
        shell.cancel(); shell.cancel();
        expect((await done.promise).type).toBe("canceled");
        expect(JSON.parse(readFileSync(path.join(shell.dir, "terminal.json"), "utf8")).snapshot.status).toBe("canceled");
    }, 15000);
    it("runner 已不在但服务子进程还活着:核实子进程身份后停掉它的进程组", async () => {
        const store = open(), runtime = new BackgroundRuntime(); runtime.bind(store);
        const service = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
        try {
            const runDir = path.join(store.dir, "runs", "r2");
            mkdirSync(runDir, { recursive: true });
            const snapshot = { taskId: "proc-r2", runId: "r2", kind: "shell" as const, background: true, description: "svc", status: "running" as const, runnerDir: runDir, recovery: "runner" as const, service: true };
            const dead = { ...processIdentity()!, start: "Thu Jan  1 00:00:00 1970" };
            writeFileSync(path.join(runDir, "runner-state.json"), JSON.stringify({ snapshot, identity: dead, childIdentity: processIdentity(service.pid!), started: true }));
            runtime.publish({ type: "started", snapshot });
            const shell = new ManagedShell(store, { ...snapshot }, e => runtime.publish(e));
            const settled = new Promise<void>(resolve => runtime.subscribe(() => { if (runtime.snapshot("proc-r2")?.status === "canceled") resolve(); }));
            shell.cancel();
            await settled;
            expect(processIdentity(service.pid!)).toBeNull();
        } finally { try { service.kill("SIGKILL"); } catch { /* 已退出 */ } runtime.dispose(); }
    }, 15000);
    it("runner 的 pid 已被别的进程复用时不误杀:不发信号,结果按未知上报", async () => {
        const store = open(), runtime = new BackgroundRuntime(); runtime.bind(store);
        const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
        try {
            const runDir = path.join(store.dir, "runs", "r1");
            const snapshot = { taskId: "proc-r1", runId: "r1", kind: "shell" as const, background: true, description: "svc", status: "running" as const, runnerDir: runDir, recovery: "runner" as const, service: true };
            mkdirSync(runDir, { recursive: true });
            const identity = { ...processIdentity(stranger.pid!)!, start: "Thu Jan  1 00:00:00 1970" }; // 同 pid、不同启动时间
            writeFileSync(path.join(runDir, "runner-state.json"), JSON.stringify({ snapshot, identity, started: true }));
            runtime.publish({ type: "started", snapshot });
            const shell = new ManagedShell(store, { ...snapshot }, e => runtime.publish(e));
            expect(() => shell.cancel()).toThrow(/pid/);
            await new Promise(r => setTimeout(r, 200));
            expect(processIdentity(stranger.pid!)).not.toBeNull();
            expect(runtime.snapshot("proc-r1")?.status).toBe("unknown");
        } finally { stranger.kill("SIGKILL"); runtime.dispose(); }
    });
    it("stops reconnecting after runner loss and reports unknown once", async () => {
        const store=open(),done=nextEvent();let unknownCount=0;
        const shell=await ManagedShell.start(store,"sleep 1",store.dir,event=>{if(event.type==="unknown")unknownCount++;done.emit(event);});shells.push(shell);
        const identity=JSON.parse(readFileSync(path.join(shell.dir,"runner-state.json"),"utf8")).identity;
        process.kill(identity.pid,"SIGKILL");
        const event=await done.promise;expect(event.type).toBe("unknown");expect(shell.snapshot.status).toBe("unknown");expect(unknownCount).toBe(1);
    },15000);

});
