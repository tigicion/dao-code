import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DurableStore } from "./durable_store.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import { SessionScheduler } from "../agent/session_scheduler.js";
import { Session } from "./session.js";
const roots: string[] = [];
const stores: DurableStore[] = [];
const identity = { host: "test", boot: "boot", pid: 123, start: "start" };
const identities = { current: () => identity, alive: () => false };
function open(dir = mkdtempSync(path.join(tmpdir(), "dao-durable-"))) { if (!roots.includes(dir))
    roots.push(dir); const s = new DurableStore(dir, "session", dir, identities); stores.push(s); return s; }
const run = { taskId: "shell-1", runId: "run-1", kind: "shell" as const, background: true, description: "test", status: "running" as const };
afterEach(() => { for (const s of stores.splice(0))
    try {
        s.close();
    }
    catch { } for (const d of roots.splice(0))
    rmSync(d, { recursive: true, force: true }); });
describe("durable recovery transactions", () => {
    it("rejects live owner and fences stale owners", () => { const s = open(); expect(() => new DurableStore(s.dir, "session", s.dir, { ...identities, alive: () => true })).toThrow(/不能并发/); const next = open(s.dir); const r = new BackgroundRuntime(); expect(() => s.saveBackground(r.checkpoint())).toThrow(/所有权/); next.saveBackground(r.checkpoint()); expect(next.background()).toBeDefined(); });
    it("rolls back event delivery and background checkpoint together", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const event = r.events()[0]!; r.stageConsumed([event.eventId]); expect(() => s.atomic(() => { s.saveBackground(r.checkpoint()); throw Error("disk fault"); })).toThrow(); expect(s.background()).toBeUndefined(); expect(s.pendingEvents()).toHaveLength(1); s.saveBackground(r.checkpoint()); expect(s.pendingEvents()).toHaveLength(0); expect(s.background()).toBeDefined(); });
    it("deduplicates terminal receipt across reopen", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const e = r.events()[0]!; s.event(e); expect(s.pendingEvents()).toHaveLength(1); s.close(); const next = open(s.dir); expect(next.event(e).seq).toBe(e.seq); expect(next.pendingEvents()).toHaveLength(1); });
    it("persists a keepAlive wait and restores it event-driven without model polling", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.prepare({ ids: [run.taskId], mode: "all" }); s.saveBackground(r.checkpoint()); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.saveBackground(restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("persists a handle-free wait and restores it event-driven", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); const first = new Session("system", "test"); const firstScheduler = new SessionScheduler({ runtime: r, session: first, save: () => s.saveBackground(r.checkpoint()), user: async () => { }, run: async () => ({ kind: "completed" }) }); firstScheduler.recover(); firstScheduler.submit("go"); await firstScheduler.settled(); expect(firstScheduler.status().state).toBe("waiting"); const stored = s.background()!; expect(stored.state).toBe("waiting"); expect(stored.wait).toBeUndefined(); expect(JSON.stringify(stored)).not.toMatch(/"mode"|"targets"/); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.saveBackground(restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("preserves paused state even when completion arrives offline", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.setState("paused"); s.saveBackground(r.checkpoint()); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: r, session, save: () => { }, user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.finished(); expect(scheduler.status().state).toBe("paused"); expect(calls).toBe(0); expect(s.pendingEvents()).toHaveLength(1); scheduler.close(); });
    it("fails closed for corrupt or future database versions", () => { const s = open(); s.db.exec("PRAGMA user_version=99"); s.close(); expect(() => open(s.dir)).toThrow(/版本/); writeFileSync(path.join(s.dir, "session.db"), "corrupt"); expect(() => open(s.dir)).toThrow(); });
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
    it("a transaction failure cannot publish a terminal event to consumers",()=>{
        const store=open(),runtime=new BackgroundRuntime();runtime.bind(store);runtime.publish({type:"started",snapshot:run});
        store.db.exec("PRAGMA query_only=ON");runtime.publish({type:"completed",snapshot:{...run,status:"completed"}});
        expect(runtime.events()).toHaveLength(0);expect(runtime.fault).toBeDefined();store.db.exec("PRAGMA query_only=OFF");expect(store.runs()[0]?.status).toBe("running");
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
