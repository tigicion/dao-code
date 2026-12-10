// 续写(--continue / /resume)时把历史里的旧 system 消息换成本次启动构建的系统提示:
// 记忆索引、工具与记忆规则以当前为准(旧会话的 system 可能还教着已删除的 MemoryWrite)。
// 代价是续写后第一次请求前缀缓存失效一次。
import type { ChatMessage } from "../client/types.js";

export function withCurrentSystemPrompt(messages: ChatMessage[], systemPrompt: string): ChatMessage[] {
  const sys: ChatMessage = { role: "system", content: systemPrompt };
  if (messages[0]?.role === "system") return [sys, ...messages.slice(1)];
  return [sys, ...messages];
}
