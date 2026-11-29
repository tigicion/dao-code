import { describe, it, expect } from "vitest";
import { parseAgentDef, type AgentDef } from "./agent_defs.js";

describe("parseAgentDef", () => {
  it("frontmatter 带已删字段(hooks/mcpServers/skills/effort 等)时仍成功解析,只保留 name/description/tools/model", () => {
    const raw = `---
name: legacy
description: 旧格式
tools: "Read, Grep"
model: deepseek-v4-flash
disallowedTools: "Write"
permissionMode: plan
maxTurns: 50
skills: "code-review"
effort: high
background: true
isolation: worktree
initialPrompt: hi
mcpServers: "github"
hooks:
  SubagentStart:
    - command: echo hi
---
正文`;
    const def = parseAgentDef("legacy", raw) as Record<string, unknown> | null;
    expect(def).not.toBeNull();
    expect(def!.tools).toEqual(["Read", "Grep"]);
    expect(def!.model).toBe("deepseek-v4-flash");
    for (const k of ["disallowedTools", "permissionMode", "maxTurns", "skills", "effort", "background", "isolation", "initialPrompt", "mcpServers", "hooks"]) {
      expect(def![k], k).toBeUndefined();
    }
  });

  it("解析最小 frontmatter(只有 name + body)", () => {
    const raw = `---
name: my-agent
description: 测试 agent
---
你是一个测试 agent。`;
    const def = parseAgentDef("my-agent", raw);
    expect(def).not.toBeNull();
    expect(def!.agentType).toBe("my-agent");
    expect(def!.whenToUse).toBe("测试 agent");
    expect(def!.source).toBe("userSettings");
    expect(def!.getSystemPrompt()).toBe("你是一个测试 agent。");
  });

  it("省略 tools = undefined(全部工具)", () => {
    const raw = `---
name: full
description: 全工具
---
go`;
    const def = parseAgentDef("full", raw);
    expect(def!.tools).toBeUndefined();
  });

  it("tools 含 * = undefined(全部工具)", () => {
    const raw = `---
name: star
description: 星号
tools: "*"
---
go`;
    const def = parseAgentDef("star", raw);
    expect(def!.tools).toBeUndefined();
  });

  it("缺少 name 返回 null", () => {
    const raw = `---
description: 无名
---
body`;
    expect(parseAgentDef("file", raw)).toBeNull();
  });

  it("缺少 body 返回 null", () => {
    const raw = `---
name: empty
description: 空 body
---`;
    expect(parseAgentDef("empty", raw)).toBeNull();
  });

});
