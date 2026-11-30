import { describe, it, expect } from "vitest";
import { toolSearchTool, shouldRegisterToolSearch } from "./tool_search.js";

describe("ToolSearch", () => {
  it("调用 ctx.searchTools 并返回结果", async () => {
    const out = await toolSearchTool.handler(
      { query: "issue" },
      { workspaceRoot: "/w", searchTools: (q) => `mcp__github__create_issue: 建 issue(命中「${q}」)` },
    );
    expect(out).toContain("mcp__github__create_issue");
  });

  it("环境不支持 → 提示", async () => {
    const out = await toolSearchTool.handler({ query: "x" }, { workspaceRoot: "/w" });
    expect(out).toContain("不支持工具搜索");
  });
});

describe("shouldRegisterToolSearch", () => {
  it("没配任何 MCP server → 不注册", () => {
    expect(shouldRegisterToolSearch({ mcpServers: {} })).toBe(false);
    expect(shouldRegisterToolSearch({})).toBe(false);
  });
  it("配了 server 就注册(即使之后连接失败)", () => {
    expect(shouldRegisterToolSearch({ mcpServers: { gh: { command: "x" } } })).toBe(true);
  });
});
