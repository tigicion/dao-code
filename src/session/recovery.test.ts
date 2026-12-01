import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { repairToolPairs } from "./recovery.js";
import { createSessionStore, loadState } from "./log.js";
import { setLang } from "../i18n/i18n.js";
import type { ChatMessage } from "../client/types.js";

const call = (id: string) => ({ id, type: "function" as const, function: { name: "Bash", arguments: "{}" } });

describe("repairToolPairs", () => {
  beforeEach(() => setLang("zh"));
  afterEach(() => setLang("en"));

  it("保留已有结果;未闭合的 tool_call 补一条\"结果未知,先核实\"", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "跑一下" },
      { role: "assistant", content: null, tool_calls: [call("done"), call("lost")] },
      { role: "tool", tool_call_id: "done", content: "ok" },
    ];
    const repaired = repairToolPairs(messages);
    expect(repaired).toHaveLength(4);
    expect(repaired[2]).toEqual({ role: "tool", tool_call_id: "done", content: "ok" });
    expect(repaired[3]).toEqual({ role: "tool", tool_call_id: "lost", content: "[恢复：结果未知] 操作可能已执行；必须先核实，禁止自动重试。" });
  });

  it("配对完整的历史原样返回", () => {
    const messages: ChatMessage[] = [
      { role: "assistant", content: null, tool_calls: [call("a")] },
      { role: "tool", tool_call_id: "a", content: "ok" },
      { role: "assistant", content: "完成" },
    ];
    expect(repairToolPairs(messages)).toEqual(messages);
  });
});

describe("续写时未闭合的 tool_call", () => {
  let base: string;
  beforeEach(() => { base = mkdtempSync(path.join(os.tmpdir(), "dao-recover-")); setLang("zh"); });
  afterEach(() => { rmSync(base, { recursive: true, force: true }); setLang("en"); });

  it("崩溃前只落盘了助手的 tool_call:续写时补一条\"结果未知,先核实\"", () => {
    const store = createSessionStore(base);
    store.saveState({
      cwd: base, model: "m",
      messages: [{ role: "user", content: "改文件" }, { role: "assistant", content: null, tool_calls: [call("pending")] }],
      usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
    });
    const resumed = repairToolPairs(loadState(base, store.id)!.messages);
    expect(resumed.at(-1)).toMatchObject({ role: "tool", tool_call_id: "pending" });
    expect(String(resumed.at(-1)!.content)).toContain("结果未知");
    expect(String(resumed.at(-1)!.content)).toContain("必须先核实");
  });
});
