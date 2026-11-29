export type ExecutionStatus = "running" | "canceling" | "completed" | "failed" | "canceled" | "interrupted" | "unknown";
export type MessageKind = "progress" | "attention";
export interface ExecutionSnapshot {
  taskId: string;
  runId: string;
  kind: "agent" | "shell";
  background: boolean;
  description: string;
  status: ExecutionStatus;
  result?: string;
  recovery?: "runner" | "in-process" | "legacy-adopted";
  runnerDir?: string;
  progress?: string;
  /** 常驻服务(Bash service=true):会话不等它结束,一次性运行可先退出;缺省按有限任务处理。 */
  service?: boolean;
  /** 派出它的那一批工具调用(同一条助手消息);同批成功结果攒齐再唤醒模型。 */
  batch?: string;
}
export interface ExecutionEvent {
  type: "started" | "progress" | "completed" | "failed" | "canceled" | "message" | "interrupted" | "unknown";
  snapshot: ExecutionSnapshot;
  message?: string;
  requiresAttention?: boolean;
  eventId?: string;
}
export interface BackgroundEvent extends ExecutionEvent {
  sessionId: string;
  eventId: string;
  seq: number;
}
export interface WaitRequest { ids: string[]; mode: "any" | "all" }
export interface WaitHandle {
  waitId: string;
  sessionId: string;
  targets: { taskId: string; runId: string }[];
  mode: "any" | "all";
  observedSeq: number;
}
export type TurnOutcome =
  | { kind: "completed" }
  | { kind: "interrupted"; reason: "user" | "shutdown" }
  | { kind: "failed"; error: Error };
export type SessionState = "idle" | "running" | "waiting" | "paused" | "closed" | "recovering";
export const isTerminal = (status: ExecutionStatus) => ["completed", "failed", "canceled", "interrupted"].includes(status);
export interface ExecutionSource {
  subscribe(listener: (event: ExecutionEvent) => void): () => void;
}
