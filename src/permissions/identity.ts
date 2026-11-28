import type { CallIdentity } from "./rules.js";

// DAO 工具名 → CC 工具名 + 取哪个参数作匹配值。让 CC settings.json 的规则原样适用于 DAO 工具。
// 返回 null = 该工具无 CC 对应(memory/todo/agent 等),退回 DAO 能力默认放行逻辑。
const MAP: Record<string, { ccTool: string; arg: string }> = {
  Bash: { ccTool: "Bash", arg: "command" },
  Read: { ccTool: "Read", arg: "path" },
  Edit: { ccTool: "Edit", arg: "path" },
  NotebookEdit: { ccTool: "Edit", arg: "path" },
  Write: { ccTool: "Write", arg: "path" },
  ListDir: { ccTool: "LS", arg: "path" },
  Grep: { ccTool: "Grep", arg: "path" },
  Glob: { ccTool: "Glob", arg: "glob" },
  WebFetch: { ccTool: "WebFetch", arg: "url" },
  WebSearch: { ccTool: "WebSearch", arg: "query" },
};

export function toCcIdentity(toolName: string, argsJson: string): CallIdentity | null {
  // MCP 工具:规则直接写工具名(mcp__server__tool),无 specifier。
  if (toolName.startsWith("mcp__")) return { ccTool: toolName, value: "" };
  const spec = MAP[toolName];
  if (!spec) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson) as Record<string, unknown>;
  } catch {
    /* 参数尚未成形/损坏:value 留空,仍可被裸工具名规则匹配 */
  }
  const raw = args[spec.arg];
  return { ccTool: spec.ccTool, value: typeof raw === "string" ? raw : "" };
}
