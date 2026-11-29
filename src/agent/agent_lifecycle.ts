// src/agent/agent_lifecycle.ts
// 驱动后台子代理跑完的生命周期:消费 runAgent 的消息流 → 实时记进任务 → 结束时以最后一条
// assistant 文本作为结果结算(completed / failed / canceled),由后台运行时把结果作为新消息送达主代理。
import type { ChatMessage } from "../client/types.js";
import { finalizeAgentTool } from "./agent_tools.js";

export interface AsyncAgentTaskManager {
  appendMessage: (taskId: string, message: ChatMessage, runId?: string) => boolean;
  update: (taskId: string, patch: { status?: "completed" | "failed" | "canceled"; result?: string }, runId?: string) => boolean;
}

export interface RunAsyncAgentLifecycleOpts {
  taskId: string;
  runId?: string;
  agentId: string;
  agentType?: string;
  isBuiltInAgent?: boolean;
  prompt: string;
  model: string;
  startTime?: number;
  /** 生成子代理的消息流 */
  makeStream: () => AsyncGenerator<ChatMessage, void>;
  taskManager: AsyncAgentTaskManager;
  abortSignal?: AbortSignal;
}

export async function runAsyncAgentLifecycle(opts: RunAsyncAgentLifecycleOpts): Promise<void> {
  const startTime = opts.startTime ?? Date.now();
  const messages: ChatMessage[] = [];

  const finalize = () => finalizeAgentTool(messages, opts.agentId, {
    prompt: opts.prompt,
    model: opts.model,
    agentType: opts.agentType ?? "general-purpose",
    startTime,
    isAsync: true,
    isBuiltInAgent: opts.isBuiltInAgent ?? false,
  });

  try {
    for await (const msg of opts.makeStream()) {
      messages.push(msg);
      opts.taskManager.appendMessage(opts.taskId, msg, opts.runId);
    }
    const text = finalize().content.map((c) => c.text).join("\n") || "(无输出)";
    opts.taskManager.update(opts.taskId, { status: opts.abortSignal?.aborted ? "canceled" : "completed", result: text }, opts.runId);
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    const partialText = finalize().content.map((c) => c.text).join("\n");
    opts.taskManager.update(opts.taskId, {
      status: opts.abortSignal?.aborted ? "canceled" : "failed",
      result: partialText ? `${errMsg}\n\n(部分输出)\n${partialText}` : errMsg,
    }, opts.runId);
  }
}
