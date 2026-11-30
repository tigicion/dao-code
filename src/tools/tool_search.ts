import { z } from "zod";
import { defineTool } from "./types.js";
import type { McpConfig } from "../mcp/mcp.js";

// 只服务 MCP:按配置里有没有 server 决定注册(按配置不按运行时数量,会话内 tools 数组保持稳定)。
export function shouldRegisterToolSearch(cfg: McpConfig): boolean {
  return Object.keys(cfg.mcpServers ?? {}).length > 0;
}

export const toolSearchTool = defineTool({
  name: "ToolSearch",
  description:
    "按关键词(匹配名称或描述,不分大小写)搜索未显示的 MCP 工具;命中的立即激活,下一次调用起可直接按名使用,本会话内一直有效。" +
    "查无结果就换个更宽泛的词。",
  descriptionEn:
    "Search hidden MCP tools by keyword (name or description, case-insensitive). Matches are activated and callable by name from your next call for the rest of the session. " +
    "On no match, try a broader term.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    query: z.string().min(1).describe("关键词"),
  }),
  handler: async (args, ctx) => {
    if (!ctx.searchTools) return "当前环境不支持工具搜索。";
    return ctx.searchTools(args.query);
  },
});
