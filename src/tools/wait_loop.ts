// 前台 Bash 里"循环 + sleep"的轮询等待:如果当时有后台任务(子代理 / Monitor / 后台 shell)在跑,
// 任一完成就提前中止这条轮询——结果会作为新消息送达,模型不该再干等。
// 没有后台任务在跑、或一直没有任务完成时(如等服务端口就绪)命令照常执行,不拦截。
import { processManager } from "./process_manager.js";
import type { ToolContext } from "./types.js";
import type { ExecutionEvent } from "../agent/background_types.js";

// 去掉引号内的内容,避免把 echo 'while sleep 1' 这类字符串当成循环。
function stripQuoted(cmd: string): string {
  return cmd.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

const LOOP_KEYWORD_RE = /(?:^|[;&|\n(]|\bdo|\bthen)\s*(?:while|until|for)\b/;
const SLEEP_RE = /\bsleep\s+\d/;

export function isPollingLoop(command: string): boolean {
  const s = stripQuoted(command);
  return LOOP_KEYWORD_RE.test(s) && /\bdo\b/.test(s) && SLEEP_RE.test(s);
}

const TERMINAL = new Set<ExecutionEvent["type"]>(["completed", "failed", "canceled"]);

export interface CompletionWatcher {
  signal: AbortSignal;
  /** 触发提前结束的那个后台任务的描述;没有任务完成则 undefined */
  finishedBy(): string | undefined;
  dispose(): void;
}

// 有后台任务在跑时返回监听器(其 signal 在父 signal 中止或任一后台任务结束时中止);否则返回 undefined。
export function watchBackgroundCompletion(ctx: Pick<ToolContext, "taskManager">, parent?: AbortSignal): CompletionWatcher | undefined {
  const tm = ctx.taskManager;
  const hasRunning = (tm?.running().some((t) => t.background) ?? false) || processManager.runningCount() > 0;
  if (!hasRunning) return undefined;

  const ac = new AbortController();
  let finished: string | undefined;
  const onEvent = (e: ExecutionEvent) => {
    if (finished || !e.snapshot.background || !TERMINAL.has(e.type)) return;
    finished = e.snapshot.description || e.snapshot.taskId;
    ac.abort();
  };
  const unsubscribers = [processManager.subscribe(onEvent), ...(tm ? [tm.subscribe(onEvent)] : [])];
  const onParentAbort = () => ac.abort();
  if (parent?.aborted) ac.abort();
  else parent?.addEventListener("abort", onParentAbort, { once: true });

  return {
    signal: ac.signal,
    finishedBy: () => finished,
    dispose: () => {
      for (const u of unsubscribers) u();
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}
