import type { Capability, Tool } from "../tools/types.js";

// 一次审批请求(对应一个待批准的 tool_call)。
export interface ApprovalRequest {
  id: string; // tool_call id
  toolName: string;
  capability: Capability;
  summary: string; // 给用户看的摘要(人类可读,命令含真实换行)
  argsJson?: string; // 原始参数(用于"始终允许"生成记忆键)
  sensitive?: boolean; // 凭据/密钥文件或硬黑名单
  dangerous?: boolean; // 硬黑名单(灾难操作):只能"仅本次"允许
  noPersist?: boolean; // 没有可记的键(硬黑名单/工具自检):不提供"始终允许"
}

export type ApprovalDecision = "once" | "session" | "always" | "deny";

// 提示函数:给一批请求,返回每个 id 的决定。注入(命令行/测试各自实现)。
export type ApprovalPrompt = (
  requests: ApprovalRequest[],
) => Promise<Map<string, ApprovalDecision>>;

// allow 直接放行;ask 弹审批;deny 直接拦截(只由工具自检产生)。
export type GateDecision = "allow" | "ask" | "deny";

// 审批门:执行器据此对每次调用裁决,并对 ask 的批量请求询问。
export interface ApprovalGate {
  decide(toolName: string, argsJson: string, tool: Tool): GateDecision;
  requestBatch(requests: ApprovalRequest[]): Promise<Map<string, boolean>>;
}
