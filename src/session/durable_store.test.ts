import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DurableStore, readDurableState } from "./durable_store.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import { SessionScheduler } from "../agent/session_scheduler.js";
import { Session } from "./session.js";
import { repairToolPairs, decideRecovery } from "./recovery.js";
import type { PersistedState } from "./log.js";
const roots: string[] = [];
const stores: DurableStore[] = [];
const identity = { host: "test", boot: "boot", pid: 123, start: "start" };
const identities = { current: () => identity, alive: () => false };
function open(dir = mkdtempSync(path.join(tmpdir(), "dao-durable-"))) { if (!roots.includes(dir))
    roots.push(dir); const s = new DurableStore(dir, "session", dir, identities); stores.push(s); return s; }
const checkpoint = (messages: PersistedState["messages"] = []): PersistedState => ({ id: "session", cwd: "/tmp", model: "test", mode: "normal", messages, usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }, updatedAt: 1, done: false });
const run = { taskId: "shell-1", runId: "run-1", kind: "shell" as const, background: true, description: "test", status: "running" as const };
afterEach(() => { for (const s of stores.splice(0))
    try {
        s.close();
    }
    catch { } for (const d of roots.splice(0))
    rmSync(d, { recursive: true, force: true }); });
describe("durable recovery transactions", () => {
    it("rejects live owner and fences stale owners", () => { const s = open(); expect(() => new DurableStore(s.dir, "session", s.dir, { ...identities, alive: () => true })).toThrow(/不能并发/); const next = open(s.dir); expect(() => s.save(checkpoint())).toThrow(/所有权/); next.save(checkpoint()); expect(readDurableState(next.dir)?.id).toBe("session"); });
    it("rolls back event delivery and transcript together", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const event = r.events()[0]!; r.stageConsumed([event.eventId]); expect(() => s.atomic(() => { s.save(checkpoint([{ role: "user", content: "result" }]), r.checkpoint()); throw Error("disk fault"); })).toThrow(); expect(s.state()).toBeUndefined(); expect(s.pendingEvents()).toHaveLength(1); s.save(checkpoint([{ role: "user", content: "result" }]), r.checkpoint()); expect(s.pendingEvents()).toHaveLength(0); expect(s.state()?.messages).toHaveLength(1); });
    it("deduplicates terminal receipt across reopen", () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const e = r.events()[0]!; s.event(e); expect(s.pendingEvents()).toHaveLength(1); s.close(); const next = open(s.dir); expect(next.event(e).seq).toBe(e.seq); expect(next.pendingEvents()).toHaveLength(1); });
    it("persists a keepAlive wait and restores it event-driven without model polling", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.prepare({ ids: [run.taskId], mode: "all" }); s.save(checkpoint(), r.checkpoint()); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.save(checkpoint(session.messages), restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("persists a handle-free wait and restores it event-driven", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); const first = new Session("system", "test"); const firstScheduler = new SessionScheduler({ runtime: r, session: first, save: () => s.save(checkpoint(first.messages), r.checkpoint()), user: async () => { }, run: async () => ({ kind: "completed" }) }); firstScheduler.recover(); firstScheduler.submit("go"); await firstScheduler.settled(); expect(firstScheduler.status().state).toBe("waiting"); const stored = s.background()!; expect(stored.state).toBe("waiting"); expect(stored.wait).toBeUndefined(); expect(JSON.stringify(stored)).not.toMatch(/"mode"|"targets"/); s.close(); const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.save(checkpoint(session.messages), restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.settled(); expect(scheduler.status().state).toBe("waiting"); expect(calls).toBe(0); restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.finished(); expect(calls).toBe(1); expect(next.pendingEvents()).toHaveLength(0); scheduler.close(); });
    it("preserves paused state even when completion arrives offline", async () => { const s = open(); const r = new BackgroundRuntime(); r.bind(s); r.publish({ type: "started", snapshot: run }); r.setState("paused"); s.save(checkpoint(), r.checkpoint()); r.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); const session = new Session("system", "test"); let calls = 0; const scheduler = new SessionScheduler({ runtime: r, session, save: () => { }, user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } }); scheduler.recover(); await scheduler.finished(); expect(scheduler.status().state).toBe("paused"); expect(calls).toBe(0); expect(s.pendingEvents()).toHaveLength(1); scheduler.close(); });
    it("keeps known tool results, repairs missing pairs and blocks unknown side effects", () => { const s = open(); s.beforeTool({ scope: "root", id: "known", name: "Write", args: "{}" }, true); s.afterTool("root", "known", { role: "tool", tool_call_id: "known", content: "written" }); s.beforeTool({ scope: "root", id: "unknown", name: "Bash", args: "{}" }, true); s.markInterruptedTools(); const repaired = repairToolPairs([{ role: "assistant", content: null, tool_calls: ["known", "unknown", "not-started"].map(id => ({ id, type: "function", function: { name: "Bash", arguments: "{}" } })) }], s); expect(repaired).toHaveLength(4); expect(repaired[1]?.content).toBe("written"); expect(repaired[2]?.content).toContain("结果未知"); expect(repaired[3]?.content).toContain("未执行"); expect(() => s.beforeTool({ scope: "root", id: "retry", name: "Write", args: "{}" }, true)).toThrow(/未知/); expect(() => s.beforeTool({ scope: "root", id: "read", name: "Read", args: "{}" }, false)).not.toThrow(); s.resolveTool("root", "unknown", "已人工确认命令没有执行，不再重试"); expect(() => s.beforeTool({ scope: "root", id: "new", name: "Write", args: "{}" }, true)).not.toThrow(); });
    it("fails closed for corrupt or future database versions", () => { const s = open(); s.db.exec("PRAGMA user_version=99"); s.close(); expect(() => readDurableState(s.dir)).toThrow(/版本/); expect(() => open(s.dir)).toThrow(/版本/); writeFileSync(path.join(s.dir, "session.db"), "corrupt"); expect(() => readDurableState(s.dir)).toThrow(); });
    it("unknown recovery clears the old wait before persisting paused", async () => {
        const store=open(),runtime=new BackgroundRuntime();runtime.bind(store);
        runtime.publish({type:"started",snapshot:run});runtime.prepare({ids:[run.taskId],mode:"all"});
        store.save(checkpoint(),runtime.checkpoint());runtime.publish({type:"unknown",snapshot:{...run,status:"unknown"},eventId:"unknown"});
        let calls=0;const scheduler=new SessionScheduler({runtime,session:new Session("sys","test"),save:()=>store.save(checkpoint(),runtime.checkpoint()),user:async()=>{},run:async()=>{calls++;return {kind:"completed"};}});
        scheduler.recover();store.save(checkpoint(),runtime.checkpoint());await scheduler.finished();
        expect(store.background()?.state).toBe("paused");expect(store.background()?.wait).toBeUndefined();expect(runtime.activeWaits).toBe(0);expect(calls).toBe(0);scheduler.close();
    });
    it("旧 all 等待记录:部分完成不唤醒,全部完成才唤醒;之后的新等待不再带句柄", async () => {
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        const b = { ...run, taskId: "shell-2", runId: "run-2" }, c = { ...run, taskId: "shell-3", runId: "run-3" };
        for (const x of [run, b, c]) r.publish({ type: "started", snapshot: x });
        r.prepare({ ids: [run.taskId, b.taskId], mode: "all" }); s.save(checkpoint(), r.checkpoint()); s.close();
        const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next); const session = new Session("system", "test"); let calls = 0;
        const scheduler = new SessionScheduler({ runtime: restored, session, save: () => next.save(checkpoint(session.messages), restored.checkpoint()), user: async () => { }, run: async () => { calls++; return { kind: "completed" }; } });
        scheduler.recover(); await scheduler.settled();
        restored.publish({ type: "completed", snapshot: { ...run, status: "completed" } }); await scheduler.settled();
        expect(calls).toBe(0); expect(scheduler.status().state).toBe("waiting");
        restored.publish({ type: "completed", snapshot: { ...b, status: "completed" } }); await scheduler.settled();
        expect(calls).toBe(1); expect(scheduler.status().state).toBe("waiting");
        const stored = next.background()!; expect(stored.state).toBe("waiting"); expect(stored.wait).toBeUndefined();
        expect(session.messages.filter((m) => String(m.content).includes("[后台任务数据"))).toHaveLength(1);
        scheduler.close();
    });
    it("历史中断确认一次后不再挡住新任务,重启后也不再要求确认", async () => {
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        r.publish({ type: "started", snapshot: run });
        r.publish({ type: "interrupted", snapshot: { ...run, status: "interrupted" }, requiresAttention: true, eventId: "run-1:interrupted" });
        const session = new Session("system", "test"); let calls = 0;
        const make = (rt: BackgroundRuntime, st: DurableStore) => new SessionScheduler({ runtime: rt, session, save: () => st.save(checkpoint(session.messages), rt.checkpoint()), user: async (t) => { session.addUser(t); }, run: async () => { calls++; return { kind: "completed" }; } });
        s.save(checkpoint(), r.checkpoint()); const scheduler = make(r, s); scheduler.recover(); await scheduler.finished();
        expect(scheduler.status().state).toBe("paused"); expect(calls).toBe(0);
        expect(decideRecovery(s, r, "shell-1", "failed", "")).toMatch(/用法/);
        expect(decideRecovery(s, r, "shell-1", "failed", "进程确认已退出")).toBeUndefined();
        scheduler.submit("继续"); await scheduler.finished();
        expect(calls).toBe(1); expect(scheduler.status().state).toBe("idle"); scheduler.close(); s.close();
        const next = open(s.dir); const restored = new BackgroundRuntime(); restored.bind(next);
        expect(restored.snapshot("shell-1")?.status).toBe("failed");
        const again = make(restored, next); again.recover(); again.submit("再来"); await again.finished();
        expect(calls).toBe(2); expect(again.status().state).toBe("idle"); again.close();
    });
    it("核实决定写入失败时整体回滚,不提示已记录、任务仍需核实", () => {
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        r.publish({ type: "started", snapshot: run });
        r.publish({ type: "interrupted", snapshot: { ...run, status: "interrupted" }, requiresAttention: true, eventId: "run-1:interrupted" });
        let recorded = false;
        s.event = () => { throw new Error("disk full"); };
        expect(decideRecovery(s, r, "shell-1", "failed", "已确认退出", () => { recorded = true; })).toMatch(/未保存.*disk full/);
        expect(recorded).toBe(false);
        expect(s.launch<{ resolvedByUser?: boolean }>("run-1")?.resolvedByUser).toBeUndefined();
        expect(s.runs().find((x) => x.runId === "run-1")?.status).toBe("interrupted"); // 持久化状态未被改写
        expect(r.fault?.message).toBe("disk full"); // 运行时记下故障,调度器会暂停会话
    });
    it("durable result attachments detect loss instead of silently truncating",()=>{
        const store=open(),runtime=new BackgroundRuntime();runtime.bind(store);const text="result ".repeat(5000);
        expect(runtime.renderResult(text)).toContain("完整输出已持久保存");expect(store.missingAttachments()).toEqual([]);
        const files=store.readMeta<Record<string,string>>("attachments")!;unlinkSync(Object.keys(files)[0]!);expect(store.missingAttachments()).toHaveLength(1);
    });
    it("a transaction failure cannot publish a terminal event to consumers",()=>{
        const store=open(),runtime=new BackgroundRuntime();runtime.bind(store);runtime.publish({type:"started",snapshot:run});
        store.db.exec("PRAGMA query_only=ON");runtime.publish({type:"completed",snapshot:{...run,status:"completed"}});
        expect(runtime.events()).toHaveLength(0);expect(runtime.fault).toBeDefined();store.db.exec("PRAGMA query_only=OFF");expect(store.runs()[0]?.status).toBe("running");
    });

});

describe("重启恢复:中断的子代理", () => {
    it("重启时仍在跑的子代理直接标 failed(不再要求 /recovery continue),用户一发消息就能继续且收到失败结果", async () => {
        const { recoverBackground } = await import("./recovery.js");
        const { createTaskManager } = await import("../agent/tasks.js");
        const s = open(); const r = new BackgroundRuntime(); r.bind(s);
        const agentRun = { taskId: "agent-1", runId: "agent-run-1", kind: "agent" as const, background: true, description: "调查", status: "running" as const };
        r.publish({ type: "started", snapshot: agentRun }); s.save(checkpoint(), r.checkpoint()); s.close();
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
