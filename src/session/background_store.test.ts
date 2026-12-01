import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackgroundStore } from "./background_store.js";
import { processIdentity } from "./process_identity.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import { SessionScheduler } from "../agent/session_scheduler.js";
import { Session } from "./session.js";
const roots: string[] = [];
const stores: BackgroundStore[] = [];
const identity = { host: "test", boot: "boot", pid: 123, start: "start" };
const identities = { current: () => identity, alive: () => false };
function open(dir = mkdtempSync(path.join(tmpdir(), "dao-durable-"))) { if (!roots.includes(dir))
    roots.push(dir); const s = new BackgroundStore(dir, "session", identities); stores.push(s); return s; }
const run = { taskId: "shell-1", runId: "run-1", kind: "shell" as const, background: true, description: "test", status: "running" as const };
afterEach(() => { for (const s of stores.splice(0))
    try {
        s.close();
    }
    catch { } for (const d of roots.splice(0))
    rmSync(d, { recursive: true, force: true }); });
describe("background.json 后台记录", () => {
    it("会话锁:持有者进程还活着时拒绝第二个进程,持有者已不在时可接管", () => {
        const s = open();
        expect(existsSync(path.join(s.dir, "owner.lock"))).toBe(true);
        expect(() => new BackgroundStore(s.dir, "session", { ...identities, alive: () => true })).toThrow(/不能并发/);
        const next = open(s.dir); // 默认 alive:()=>false,视为旧持有者已退出
        next.saveBackground(new BackgroundRuntime().checkpoint()); expect(next.background()).toBeDefined();
        next.close(); expect(existsSync(path.join(s.dir, "owner.lock"))).toBe(false);
    });
    it("送达标记与检查点一起落盘;重开后已送达的事件不再待处理", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const event = r.events()[0]!; r.stageConsumed([event.eventId]); expect(s.pendingEvents()).toHaveLength(1); s.saveBackground(r.checkpoint()); expect(s.pendingEvents()).toHaveLength(0); expect(s.delivered(event.eventId)).toBe(true); s.close(); const next = open(s.dir); expect(next.pendingEvents()).toHaveLength(0); expect(next.delivered(event.eventId)).toBe(true); expect(next.runs()[0]?.status).toBe("completed"); });
    it("deduplicates terminal receipt across reopen", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const e = r.events()[0]!; s.event(e); expect(s.pendingEvents()).toHaveLength(1); s.close(); const next = open(s.dir); expect(next.event(e).seq).toBe(e.seq); expect(next.pendingEvents()).toHaveLength(1); });
    it("persists a keepAlive wait and restores it event-driven without model polling", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.prepare({ ids: [run.taskId], mode: "all" }); s.saveBackground(r.checkpoint()); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.saveBackground(restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("persists a handle-free wait and restores it event-driven", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); const first = new Session("system", "test"); const firstScheduler = new SessionScheduler({ runtime: r, session: first, save: () => s.saveBackground(r.checkpoint()), user: async () => { }, run: async () => ({ kind: "completed" }) }); firstScheduler.recover(); firstScheduler.submit("go"); await firstScheduler.settled(); expect(firstScheduler.status().state).toBe("waiting"); const stored = s.background()!; expect(stored.state).toBe("waiting"); expect(stored.wait).toBeUndefined(); expect(JSON.stringify(stored)).not.toMatch(/"mode"|"targets"/); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.saveBackground(restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("preserves paused state even when completion arrives offline", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.setState("paused"); s.saveBackground(r.checkpoint()); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: r, session, save: () => { }, user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.finished(); expect(scheduler.status().state).toBe("paused"); expect(calls).toBe(0); expect(s.pendingEvents()).toHaveLength(1); scheduler.close(); });
    it("残留锁的 pid 已被别的用户的进程复用(pid 1,启动时间不同):接管锁,不因 EPERM 失败", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "dao-durable-")); roots.push(dir);
        writeFileSync(path.join(dir, "owner.lock"), JSON.stringify({ ...processIdentity()!, pid: 1, start: "Thu Jan  1 00:00:00 1970" }));
        const s = new BackgroundStore(dir, "session"); stores.push(s);
        expect(JSON.parse(readFileSync(path.join(dir, "owner.lock"), "utf8")).pid).toBe(process.pid);
    });
    it("打开时清掉崩溃残留的 state.json 与 background.json 临时文件", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "dao-durable-"));
        for (const name of ["state.json.abc.tmp", "background.json.def.tmp"]) writeFileSync(path.join(dir, name), "x");
        open(dir);
        expect(existsSync(path.join(dir, "state.json.abc.tmp"))).toBe(false);
        expect(existsSync(path.join(dir, "background.json.def.tmp"))).toBe(false);
    });
    it("background.json 损坏时拒绝打开且释放会话锁", () => { const s = open(); s.close(); writeFileSync(path.join(s.dir, "background.json"), "{corrupt"); expect(() => open(s.dir)).toThrow(/background\.json/); expect(existsSync(path.join(s.dir, "owner.lock"))).toBe(false); });
    it("只有 session.db 的旧会话:后台状态为空,能正常打开", () => { const dir = mkdtempSync(path.join(tmpdir(), "dao-durable-")); writeFileSync(path.join(dir, "session.db"), "SQLite format 3\0"); const s = open(dir); expect(s.runs()).toEqual([]); expect(s.pendingEvents()).toEqual([]); expect(s.background()).toBeUndefined(); const r = new BackgroundRuntime(); r.bind(s); s.saveBackground(r.checkpoint()); expect(JSON.parse(readFileSync(path.join(dir, "background.json"), "utf8")).state).toBe("idle"); });
    it("重启时等待目标结果未知:不再暂停,直接带着 unknown 事件唤醒模型并清掉旧等待", async () => {
        const store=open(),runtime=new BackgroundRuntime();runtime.bind(store);
        runtime.publish({type:"started",snapshot:run});runtime.prepare({ids:[run.taskId],mode:"all"});
        store.saveBackground(runtime.checkpoint());runtime.publish({type:"unknown",snapshot:{...run,status:"unknown"},eventId:"unknown"});
        let calls=0;const scheduler=new SessionScheduler({runtime,session:new Session("sys","test"),save:()=>store.saveBackground(runtime.checkpoint()),user:async()=>{},run:async()=>{calls++;return {kind:"completed"};}});
        scheduler.recover();store.saveBackground(runtime.checkpoint());await scheduler.finished();
        expect(store.background()?.state).toBe("idle");expect(store.background()?.wait).toBeUndefined();expect(runtime.activeWaits).toBe(0);expect(calls).toBe(1);expect(store.pendingEvents()).toHaveLength(0);scheduler.close();
    });
    it("旧 all 等待记录:部分完成不唤醒,全部完成才唤醒;之后的新等待不再带句柄", async () => {
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        const b = { ...run, taskId: "shell-2", runId: "run-2" }, c = { ...run, taskId: "shell-3", runId: "run-3" };
        for (const x of [run, b, c]) r.publish({ type: "started", snapshot: x });
        r.prepare({ ids: [run.taskId, b.taskId], mode: "all" }); s.saveBackground(r.checkpoint()); s.close();
        const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0;
        const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.saveBackground(restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } });
        scheduler.recover(); await scheduler.settled();
        restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.settled();
        expect(calls).toBe(0); expect(scheduler.status().state).toBe("waiting");
        restored.publish({ type: "completed", snapshot: { ...b, status: "completed" } }); await scheduler.settled();
        expect(calls).toBe(1); expect(scheduler.status().state).toBe("waiting");
        const stored = next.background()!; expect(stored.state).toBe("waiting"); expect(stored.wait).toBeUndefined();
        expect(session.messages.filter((m) => String(m.content).includes("[后台任务数据"))).toHaveLength(1);
        scheduler.close();
    });
    it("落盘失败时终态事件不交给消费者,内存与磁盘保持上一份", () => {
        const store = open(), runtime = new BackgroundRuntime(); runtime.bind(store); runtime.publish({ type: "started", snapshot: run });
        chmodSync(store.dir, 0o500);
        try { runtime.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); } finally { chmodSync(store.dir, 0o700); }
        expect(runtime.events()).toHaveLength(0); expect(runtime.fault).toBeDefined(); expect(store.runs()[0]?.status).toBe("running"); expect(store.pendingEvents()).toHaveLength(0);
    });

});

describe("重启恢复:中断的子代理", () => {
    it("已中断的后台运行不再挡住自动唤醒:中断事件和之后的新结果都直接交给模型", async () => {
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        r.publish({ type: "started", snapshot: run });
        r.publish({ type: "interrupted", snapshot: { ...run, status: "interrupted" }, requiresAttention: true, eventId: "run-1:interrupted" });
        s.saveBackground(r.checkpoint());
        let calls = 0; const session = new Session("sys", "test");
        const scheduler = new SessionScheduler({ runtime: r, session, save: () => s.saveBackground(r.checkpoint()), user: async () => {}, run: async () => { calls++; return { kind: "completed" }; } });
        scheduler.recover(); await scheduler.finished();
        scheduler.submit("继续"); await scheduler.finished(); // 重启后有待处理事件:先暂停,用户发一条消息
        expect(calls).toBe(1);
        expect(r.snapshot("shell-1")?.status).toBe("interrupted");
        const next = { ...run, taskId: "shell-2", runId: "run-2" };
        r.publish({ type: "started", snapshot: next });
        r.publish({ type: "completed", snapshot: { ...next, status: "completed" } });
        await scheduler.finished();
        expect(calls).toBe(2); // 没有用户输入也被唤醒
        expect(scheduler.status().state).toBe("idle");
        scheduler.close();
    });
    it("重启时仍在跑的子代理直接标 failed(不再要求 /recovery continue),用户一发消息就能继续且收到失败结果", async () => {
        const { recoverBackground } = await import("./recovery.js");
        const { createTaskManager } = await import("../agent/tasks.js");
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        const agentRun = { taskId: "agent-1", runId: "agent-run-1", kind: "agent" as const, background: true, description: "调查", status: "running" as const };
        r.publish({ type: "started", snapshot: agentRun }); s.saveBackground(r.checkpoint()); s.close();
        const next = open(s.dir); const restored = new BackgroundRuntime();
        await recoverBackground(next, restored, createTaskManager());
        expect(restored.snapshot("agent-1")?.status).toBe("failed");
        expect(restored.snapshot("agent-1")?.result).toContain("重新派发");
        let calls = 0; const session = new Session("sys", "test");
        const scheduler = new SessionScheduler({ runtime: restored, session, save: () => {}, user: async () => {}, run: async () => { calls++; return { kind: "completed" }; } });
        scheduler.recover(); await scheduler.finished();
        scheduler.submit("继续"); await scheduler.finished();
        expect(calls).toBe(1);
        expect(scheduler.status().state).toBe("idle");
        expect(session.messages.some((m) => m.role === "user" && String(m.content).includes("重新派发"))).toBe(true);
        scheduler.close();
    });
});
