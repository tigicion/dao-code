import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "../tools/types.js";
import { isConnError, unpack, mcpToolName, type ElicitHandler } from "./mcp.js";
import { FAKE, startMgr } from "./__fixtures__/start-mgr.js";
const ctx = {} as ToolContext; // mcp handler 不读 ctx

describe("isConnError", () => {
  it("连接断裂类报错 → true(据此触发重连)", () => {
    for (const m of ["Connection closed", "transport closed", "write after end", "EPIPE", "ECONNRESET", "server terminated", "not connected", "broken pipe"]) {
      expect(isConnError(new Error(m))).toBe(true);
    }
  });
  it("普通工具错误 → false(不重连,避免掩盖真错)", () => {
    expect(isConnError(new Error("invalid arguments: msg required"))).toBe(false);
    expect(isConnError("boom")).toBe(false);
  });
});

describe("unpack", () => {
  it("拼接多个 text 块", () => {
    expect(unpack({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("a\nb");
  });
  it("图片/音频块 → 占位,不把 base64 灌进上下文", () => {
    const big = "A".repeat(50_000);
    const out = unpack({ content: [{ type: "image", data: big, mimeType: "image/png" }, { type: "audio", data: big, mimeType: "audio/wav" }] });
    expect(out).not.toContain("AAAA");
    expect(out).toContain("image/png");
    expect(out).toContain("audio/wav");
  });
  it("其它非 text 块 → JSON 保留", () => {
    expect(unpack({ content: [{ type: "resource_link", uri: "file:///x" }] })).toContain("file:///x");
  });
  it("isError → 带错误前缀,模型不会当成功", () => {
    expect(unpack({ isError: true, content: [{ type: "text", text: "boom" }] })).toMatch(/^\[MCP 工具报错\]/);
  });
  it("空内容 → 占位串", () => {
    expect(unpack({ content: [] })).toBe("(无输出)");
    expect(unpack({})).toBe("(无输出)");
  });
});

describe("mcpToolName", () => {
  it("常规名 → mcp__server__tool", () => {
    expect(mcpToolName("github", "create_issue")).toBe("mcp__github__create_issue");
  });
  it("非法字符 → 替换为 _", () => {
    expect(mcpToolName("my.server", "do thing/x")).toBe("mcp__my_server__do_thing_x");
  });
  it("超 64 字符 → 截断加哈希,稳定且不同名不撞", () => {
    const a = mcpToolName("server", "x".repeat(80));
    const b = mcpToolName("server", "x".repeat(81));
    expect(a.length).toBeLessThanOrEqual(64);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).toBe(mcpToolName("server", "x".repeat(80)));
    expect(a).not.toBe(b);
  });
});

describe("McpManager(真实 stdio 子进程)", () => {
  it("连上 server:发现工具(mcp__<server>__<tool> 前缀)并能调用", async () => {
    const { registry, mgr } = await startMgr({ fake: { command: "node", args: [FAKE] } });
    try {
      expect(mgr.getServerStatus()).toEqual([{ name: "fake", tools: 1, ok: true }]);
      const echo = registry.get("mcp__fake__echo");
      expect(echo).toBeTruthy();
      expect(echo!.capability).toBe("network");
      expect(await echo!.handler({ msg: "hi" }, ctx)).toBe("echo:hi");
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("单个 server 失败不影响其余;失败原因保留在 status.error(不是笼统的未连接)", async () => {
    const { registry, mgr } = await startMgr({
      bad: { command: "dao-no-such-cmd-xyz", args: [] },
      fake: { command: "node", args: [FAKE] },
    });
    try {
      const st = mgr.getServerStatus();
      const bad = st.find((s) => s.name === "bad");
      expect(bad?.ok).toBe(false);
      expect(bad?.error).toBeTruthy();
      expect(bad?.error).not.toBe("未连接");
      expect(st.find((s) => s.name === "fake")?.ok).toBe(true);
      expect(registry.get("mcp__fake__echo")).toBeDefined();
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("init 并行连接:两个各慢 1.5s 的 server 总耗时 < 2 个串行", async () => {
    const slow = { command: "node", args: [FAKE], env: { MCP_FAKE_DELAY_MS: "1500" } };
    const t0 = Date.now();
    const { mgr } = await startMgr({ a: slow, b: slow });
    const dt = Date.now() - t0;
    try {
      expect(mgr.getServerStatus().every((s) => s.ok)).toBe(true);
      expect(dt).toBeLessThan(2900);
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("server 崩溃 → 自动重连重试一次并成功返回", async () => {
    const crashFile = path.join(mkdtempSync(path.join(os.tmpdir(), "dao-mcp-crash-")), "count");
    const { registry, mgr } = await startMgr({
      fake: { command: "node", args: [FAKE], env: { MCP_FAKE_CRASH_FILE: crashFile, MCP_FAKE_CRASH_ON: "0" } },
    });
    try {
      const echo = registry.get("mcp__fake__echo")!;
      expect(await echo.handler({ msg: "alive" }, ctx)).toBe("echo:alive");
      expect(readFileSync(crashFile, "utf8")).toBe("2"); // 坐实真的崩过一次
      expect(mgr.getServerStatus().find((s) => s.name === "fake")?.ok).toBe(true);
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("并发调用同时撞上崩溃 → 只重连一次,两个调用都成功", async () => {
    const crashFile = path.join(mkdtempSync(path.join(os.tmpdir(), "dao-mcp-crash-")), "count");
    const { registry, mgr } = await startMgr({
      fake: { command: "node", args: [FAKE], env: { MCP_FAKE_CRASH_FILE: crashFile, MCP_FAKE_CRASH_ON: "0" } },
    });
    try {
      const echo = registry.get("mcp__fake__echo")!;
      const [a, b] = await Promise.all([echo.handler({ msg: "a" }, ctx), echo.handler({ msg: "b" }, ctx)]);
      expect([a, b]).toEqual(["echo:a", "echo:b"]);
      expect(mgr.reconnectCount("fake")).toBe(1);
    } finally {
      await mgr.close();
    }
  }, 20000);
});

describe("McpManager(resources / prompts / elicitation / isError)", () => {
  const rich = (onElicit?: ElicitHandler) =>
    startMgr({ fake: { command: "node", args: [FAKE], env: { MCP_FAKE_RICH: "1" } } }, onElicit);

  it("声明 resources/prompts 能力 → 合成 list_resources/read_resource、list_prompts/get_prompt 四个工具,且都能调用", async () => {
    const { registry, mgr } = await rich();
    try {
      const listRes = registry.get("mcp__fake__list_resources")!;
      const readRes = registry.get("mcp__fake__read_resource")!;
      const listPrompts = registry.get("mcp__fake__list_prompts")!;
      const getPrompt = registry.get("mcp__fake__get_prompt")!;
      expect(readRes.description).not.toContain("mem://greeting");
      expect(readRes.description).toContain("list_resources");
      expect(getPrompt.description).toContain("list_prompts");
      expect(await listRes.handler({}, ctx)).toContain("mem://greeting");
      expect(await listPrompts.handler({}, ctx)).toContain("greet");
      expect(await readRes.handler({ uri: "mem://greeting" }, ctx)).toBe("hello-resource");
      expect(await getPrompt.handler({ name: "greet", arguments: { who: "dao" } }, ctx)).toContain("say hi to dao");
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("工具返回 isError → 结果带错误前缀", async () => {
    const { registry, mgr } = await rich();
    try {
      expect(await registry.get("mcp__fake__fail")!.handler({}, ctx)).toMatch(/^\[MCP 工具报错\][\s\S]*boom/);
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("elicitation:server 中途要输入 → 转 onElicit;accept 带 content 回灌 server", async () => {
    const { registry, mgr } = await rich(async () => ({ action: "accept", content: { name: "dao" } }));
    try {
      expect(await registry.get("mcp__fake__ask_name")!.handler({}, ctx)).toBe("hi dao");
    } finally {
      await mgr.close();
    }
  }, 20000);

  it("elicitation:onElicit 婉拒 → server 侧收到 decline", async () => {
    const { registry, mgr } = await rich(async () => ({ action: "decline" }));
    try {
      expect(await registry.get("mcp__fake__ask_name")!.handler({}, ctx)).toBe("elicit:decline");
    } finally {
      await mgr.close();
    }
  }, 20000);
});
