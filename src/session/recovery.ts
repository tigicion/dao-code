import type { ChatMessage } from "../client/types.js";
import type { BackgroundRuntime } from "../agent/background_runtime.js";
import type { TaskManager } from "../agent/tasks.js";
import type { BackgroundStore } from "./background_store.js";
import { processManager } from "../tools/process_manager.js";
import { t } from "../i18n/i18n.js";
import { isTerminal } from "../agent/background_types.js";
/** 保留助手消息与已有结果;缺结果的 tool_call 补"结果未知,先核实"——无法区分没执行与执行了没记下,绝不重放。 */
export function repairToolPairs(messages: ChatMessage[]): ChatMessage[] {
    const out: ChatMessage[] = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        out.push(m);
        if (m.role !== "assistant" || !m.tool_calls?.length)
            continue;
        const results = new Map<string, ChatMessage>();
        while (messages[i + 1]?.role === "tool") {
            const r = messages[++i]!;
            if (r.role === "tool")
                results.set(r.tool_call_id, r);
        }
        for (const call of m.tool_calls)
            out.push(results.get(call.id) ?? { role: "tool", tool_call_id: call.id, content: t("recovery.unknownResult") });
    }
    return out;
}
export async function recoverBackground(store: BackgroundStore, runtime: BackgroundRuntime, tasks: TaskManager) {
    runtime.bind(store);
    processManager.bindStore(store);
    for (const original of store.runs()) {
        let snapshot = { ...original };
        // 已有终态的运行不再重连;运行中或结果未知的重连 runner,读它的收据或订阅后续进展。
        if (snapshot.kind === "shell" && snapshot.recovery === "runner") {
            if (isTerminal(snapshot.status))
                continue;
            try {
                await processManager.recover(snapshot);
            }
            catch (error) {
                snapshot = { ...snapshot, status: "unknown", result: `[恢复需核实] ${String(error)}` };
                runtime.publish({ type: "unknown", snapshot, requiresAttention: true, eventId: `${snapshot.runId}:recovery-unknown` });
            }
        }
        else {
            if ((snapshot.status === "running" || snapshot.status === "canceling") && snapshot.kind === "agent") {
                // 子代理不支持续跑:重启时直接以 failed 结算,结果作为普通后台消息送达,由模型决定是否重新派发。
                snapshot = { ...snapshot, status: "failed", result: "进程重启时该子代理被中断,未继续执行;如仍需要,请重新派发。" };
                runtime.publish({ type: "failed", snapshot, eventId: `${snapshot.runId}:interrupted` });
            }
            else if (snapshot.status === "running" || snapshot.status === "canceling") {
                snapshot = { ...snapshot, status: "interrupted", result: "原执行进程已结束；请检查检查点后显式继续，未自动重放。" };
                runtime.publish({ type: "interrupted", snapshot, requiresAttention: true, eventId: `${snapshot.runId}:interrupted` });
            }
            if (snapshot.kind === "agent")
                tasks.restore(snapshot, store.agents().find(a => a.runId === snapshot.runId)?.messages);
        }
    }
    if (runtime.fault)
        throw runtime.fault;
}
