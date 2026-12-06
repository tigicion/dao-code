import { describe, it, expect } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "./registry.js";
import { defineTool } from "./types.js";

function makeEcho() {
  return defineTool({
    name: "echo",
    description: "echoes the text",
    capability: "read",
    approval: "auto",
    schema: z.object({ text: z.string() }),
    handler: async (args) => `echo:${args.text}`,
  });
}

describe("ToolRegistry", () => {
  it("registers and dispatches a tool with validated args", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    const out = await reg.dispatch("echo", '{"text":"hi"}', { workspaceRoot: "/tmp" });
    expect(out).toBe("echo:hi");
  });

  it("exposes API tools in registration order with name/description/parameters", () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    const api = reg.toApiTools();
    expect(api).toHaveLength(1);
    expect(api[0]!.type).toBe("function");
    expect(api[0]!.function.name).toBe("echo");
    expect(api[0]!.function.description).toBe("echoes the text");
    expect((api[0]!.function.parameters as any).type).toBe("object");
  });

  it("throws on unknown tool", async () => {
    const reg = new ToolRegistry();
    await expect(reg.dispatch("nope", "{}", { workspaceRoot: "/tmp" })).rejects.toThrow(/unknown tool: nope/);
  });

  it("throws on invalid JSON arguments", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    await expect(reg.dispatch("echo", "{not json", { workspaceRoot: "/tmp" })).rejects.toThrow(
      /invalid JSON arguments for echo/,
    );
  });

  it("半截 JSON(单次输出被截断)→ 抢救出已生成内容,报诊断信息 + 拆分建议,不静默执行", async () => {
    // 根因(真实撞见:20260717-143212-b8wt):Write 的 content 太长,单次输出预算不够,
    // JSON 参数生成到一半被截断(unterminated string)。之前只报一句"invalid JSON arguments",
    // 模型看不出截了多少、截在哪,原地重试同一个必然还是太大的调用。
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    const truncated = '{"text": "这是一段很长的文本,写到一半就断掉了没有收尾';
    await expect(reg.dispatch("echo", truncated, { workspaceRoot: "/tmp" })).rejects.toThrow(
      /invalid JSON arguments for echo.*被截断.*text\(\d+ 字符.*拆成更小的几次调用/s,
    );
  });

  it("真的是格式错乱(不是截断)时,抢救失败仍报原样的简短错误", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    await expect(reg.dispatch("echo", "{not json", { workspaceRoot: "/tmp" })).rejects.toThrow(
      "invalid JSON arguments for echo",
    );
  });

  it("多余参数值为空(\"\"/null)→ 静默丢弃,照常执行、不加提示", async () => {
    // 真实撞见(20261206-101701-w04g):GLM 给 Grep 凭空带了 "output_dir": ""
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    const out = await reg.dispatch("echo", '{"text":"hi","output_dir":"","x":null}', { workspaceRoot: "/tmp" });
    expect(out).toBe("echo:hi");
  });

  it("多余参数有值 → 照常执行,结果末尾提示哪些参数被忽略", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    const out = await reg.dispatch("echo", '{"text":"hi","multiline":true,"output_dir":""}', { workspaceRoot: "/tmp" });
    expect(out).toMatch(/^echo:hi\n/);
    expect(out).toMatch(/已忽略.*multiline/);
    expect(out).not.toMatch(/output_dir/);
  });

  it("throws when args fail schema validation", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    await expect(reg.dispatch("echo", '{"text":123}', { workspaceRoot: "/tmp" })).rejects.toThrow();
  });

  it("缺必填字段 + 传了错误参数名(记串)→ 提示点出传了什么、工具要什么", async () => {
    // 真实撞见(20260916-154427-ebx2):模型把 Glob 的参数名记串,
    // zod 报原始 JSON 数组,模型要自己解析才知道哪错了。优化后应直接点出"你传了 glob,但工具不含 pattern"。
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "Glob",
      description: "search files",
      capability: "read", approval: "auto",
      schema: z.object({
        pattern: z.string().describe("文件名/路径 glob"),
        path: z.string().optional().describe("搜索子目录"),
      }),
      handler: async () => "",
    }));
    await expect(reg.dispatch("Glob", '{"glob": "**/*.ts"}', { workspaceRoot: "/tmp" })).rejects.toThrow(
      /Glob 缺少必填参数「pattern」.*你传了 \[glob\].*参数名可能写错了.*Glob 接受的参数.*pattern\(string, 必填/s,
    );
  });

  it("单必填字段工具缺参数 → 附最小调用示例", async () => {
    // Grep 缺 pattern 是高频错误:模型把 pattern 记串或漏传。最小调用示例比参数列表更直接。
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "Grep",
      description: "search content",
      capability: "read", approval: "auto",
      schema: z.object({
        pattern: z.string().describe("正则表达式"),
        path: z.string().optional().describe("搜索子目录"),
      }),
      handler: async () => "",
    }));
    await expect(reg.dispatch("Grep", '{"path": "src"}', { workspaceRoot: "/tmp" })).rejects.toThrow(
      /Grep 缺少必填参数「pattern」.*最小调用示例:Grep\(\{"pattern": "<值>"\}\)/s,
    );
  });

  it("多必填字段工具缺参数 → 不附最小调用示例(示例太长反而干扰)", async () => {
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "Multi",
      description: "multi required",
      capability: "read", approval: "auto",
      schema: z.object({
        a: z.string(),
        b: z.string(),
      }),
      handler: async () => "",
    }));
    try {
      await reg.dispatch("Multi", '{"a": "x"}', { workspaceRoot: "/tmp" });
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).not.toContain("最小调用示例");
    }
  });

  it("缺必填字段 + 没传任何参数 → 提示缺哪个字段、工具要什么", async () => {
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "Read",
      description: "read file",
      capability: "read", approval: "auto",
      schema: z.object({ file_path: z.string().describe("文件路径") }),
      handler: async () => "",
    }));
    await expect(reg.dispatch("Read", "{}", { workspaceRoot: "/tmp" })).rejects.toThrow(
      /Read 缺少必填参数「file_path」.*Read 需要参数「file_path」.*但你没传任何参数.*Read 接受的参数.*file_path\(string, 必填/s,
    );
  });

  it("类型不对(传 number 但要 string)→ 提示期望/实际类型", async () => {
    const reg = new ToolRegistry();
    reg.register(makeEcho());
    await expect(reg.dispatch("echo", '{"text":123}', { workspaceRoot: "/tmp" })).rejects.toThrow(
      /echo 参数「text」需要 string,收到 number.*echo 接受的参数.*text\(string, 必填/s,
    );
  });
});

describe("ToolRegistry descriptionEn", () => {
  it("uses descriptionEn when lang=en, falls back to description otherwise", () => {
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "t1", description: "中文描述", descriptionEn: "English description",
      capability: "read", approval: "auto", schema: z.object({}), handler: async () => "",
    }));
    reg.register(defineTool({
      name: "t2", description: "只有中文",
      capability: "read", approval: "auto", schema: z.object({}), handler: async () => "",
    }));
    const en = reg.toApiTools(undefined, "en");
    expect(en[0]!.function.description).toBe("English description");
    expect(en[1]!.function.description).toBe("只有中文"); // fallback
    const zh = reg.toApiTools(undefined, "zh");
    expect(zh[0]!.function.description).toBe("中文描述");
    const def = reg.toApiTools();
    expect(def[0]!.function.description).toBe("中文描述"); // default zh
  });

  it("passes predicate and lang together", () => {
    const reg = new ToolRegistry();
    reg.register(defineTool({
      name: "r", description: "读", descriptionEn: "Read",
      capability: "read", approval: "auto", schema: z.object({}), handler: async () => "",
    }));
    reg.register(defineTool({
      name: "w", description: "写", descriptionEn: "Write",
      capability: "write", approval: "required", schema: z.object({}), handler: async () => "",
    }));
    const api = reg.toApiTools((t) => t.capability !== "write", "en");
    expect(api).toHaveLength(1);
    expect(api[0]!.function.description).toBe("Read");
  });
});

const mk = (name: string) =>
  defineTool({ name, description: name, capability: "read", approval: "auto", schema: z.object({}), handler: async () => "" });

describe("ToolRegistry.subsetExcluding", () => {
  it("保留除排除名外的全部工具,维持插入顺序", () => {
    const r = new ToolRegistry();
    ["a", "b", "c", "d"].forEach((n) => r.register(mk(n)));
    const sub = r.subsetExcluding(new Set(["b", "d"]));
    expect(sub.get("a")).toBeDefined();
    expect(sub.get("c")).toBeDefined();
    expect(sub.get("b")).toBeUndefined();
    expect(sub.get("d")).toBeUndefined();
    expect(sub.toApiTools().map((t) => t.function.name)).toEqual(["a", "c"]);
  });
  it("排除空集 → 全保留", () => {
    const r = new ToolRegistry();
    ["a", "b"].forEach((n) => r.register(mk(n)));
    expect(r.subsetExcluding(new Set()).toApiTools()).toHaveLength(2);
  });
});

const mkMcp = (name: string, description: string) =>
  defineTool({ name, description, capability: "network", approval: "suggest", schema: z.object({}), handler: async () => "" });

// 填满前 5 个自动激活名额的 filler 工具(名字不含任何后面测试会搜的关键词,避免误命中)。
const fillAutoActivateQuota = (r: ToolRegistry) => {
  for (let i = 0; i < 5; i++) r.register(mkMcp(`mcp__filler${i}__noop`, "占位"));
};

describe("ToolRegistry MCP 可见性(isMcpVisible/searchAndActivateMcp)", () => {
  it("非 mcp__ 前缀的工具永远可见", () => {
    const r = new ToolRegistry();
    r.register(mk("Read"));
    expect(r.isMcpVisible("Read")).toBe(true);
  });

  it("前 5 个注册的 mcp__ 工具自动可见,不用搜索激活", () => {
    const r = new ToolRegistry();
    r.register(mkMcp("mcp__github__create_issue", "在 GitHub 建一个 issue"));
    expect(r.isMcpVisible("mcp__github__create_issue")).toBe(true);
  });

  it("超出自动激活名额的 mcp__ 工具默认不可见,搜到并激活后可见", () => {
    const r = new ToolRegistry();
    fillAutoActivateQuota(r); // 占满前 5 个名额
    r.register(mkMcp("mcp__github__create_issue", "在 GitHub 建一个 issue"));
    expect(r.isMcpVisible("mcp__github__create_issue")).toBe(false);
    const out = r.searchAndActivateMcp("issue");
    expect(out).toContain("mcp__github__create_issue");
    expect(out).toContain("已激活");
    expect(r.isMcpVisible("mcp__github__create_issue")).toBe(true);
  });

  it("按描述关键词也能命中(不止工具名)", () => {
    const r = new ToolRegistry();
    fillAutoActivateQuota(r);
    r.register(mkMcp("mcp__github__foo", "在 GitHub 建一个 issue"));
    const out = r.searchAndActivateMcp("GitHub");
    expect(out).toContain("mcp__github__foo");
  });

  it("不分大小写", () => {
    const r = new ToolRegistry();
    fillAutoActivateQuota(r);
    r.register(mkMcp("mcp__github__create_issue", "desc"));
    expect(r.searchAndActivateMcp("ISSUE")).toContain("mcp__github__create_issue");
  });

  it("查无命中 → 提示,不激活任何东西", () => {
    const r = new ToolRegistry();
    fillAutoActivateQuota(r);
    r.register(mkMcp("mcp__github__foo", "desc"));
    const out = r.searchAndActivateMcp("不存在的关键词xyz");
    expect(out).toContain("没有 MCP 工具匹配");
    expect(r.isMcpVisible("mcp__github__foo")).toBe(false);
  });

  it("空查询 → 提示提供关键词", () => {
    const r = new ToolRegistry();
    expect(r.searchAndActivateMcp("  ")).toContain("请提供搜索关键词");
  });
});

describe("ToolRegistry.unregisterByPrefix", () => {
  it("按前缀批量移除工具,返回被移除的名字列表", () => {
    const r = new ToolRegistry();
    r.register(mk("Read"));
    r.register(mkMcp("mcp__github__create_issue", "desc"));
    r.register(mkMcp("mcp__github__list_repos", "desc"));
    r.register(mkMcp("mcp__sentry__get_error", "desc"));
    const removed = r.unregisterByPrefix("mcp__github__");
    expect(removed).toEqual(["mcp__github__create_issue", "mcp__github__list_repos"]);
    expect(r.get("mcp__github__create_issue")).toBeUndefined();
    expect(r.get("mcp__github__list_repos")).toBeUndefined();
    expect(r.get("mcp__sentry__get_error")).toBeDefined();
    expect(r.get("Read")).toBeDefined();
  });

  it("同时清除 activatedMcp 中对应条目", () => {
    const r = new ToolRegistry();
    fillAutoActivateQuota(r); // 占满前 5 个自动激活名额,让接下来的注册需要显式激活(不被自动激活混淆)
    r.register(mkMcp("mcp__github__create_issue", "desc"));
    r.searchAndActivateMcp("issue");
    expect(r.isMcpVisible("mcp__github__create_issue")).toBe(true);
    r.unregisterByPrefix("mcp__github__");
    // 5 个 filler 仍然占着全部自动激活名额,重新注册这一个工具时没有空位可捡——
    // 验证的是 activatedMcp 里那条记录被真正清掉了(不是巧合下仍然可见),
    // 不是"注册就一定自动可见"(那要看当时还有没有空位)。
    r.register(mkMcp("mcp__github__create_issue", "desc"));
    expect(r.isMcpVisible("mcp__github__create_issue")).toBe(false);
  });

  it("不匹配任何工具时返回空数组", () => {
    const r = new ToolRegistry();
    r.register(mk("Read"));
    expect(r.unregisterByPrefix("mcp__nonexistent__")).toEqual([]);
    expect(r.get("Read")).toBeDefined();
  });
});

describe("ToolRegistry.countMcpTools", () => {
  it("统计 mcp__ 前缀的工具数", () => {
    const r = new ToolRegistry();
    r.register(mk("Read"));
    r.register(mk("Write"));
    r.register(mkMcp("mcp__a__t1", "d"));
    r.register(mkMcp("mcp__b__t2", "d"));
    r.register(mkMcp("mcp__b__t3", "d"));
    expect(r.countMcpTools()).toBe(3);
  });

  it("无 MCP 工具时返回 0", () => {
    const r = new ToolRegistry();
    r.register(mk("Read"));
    expect(r.countMcpTools()).toBe(0);
  });
});
