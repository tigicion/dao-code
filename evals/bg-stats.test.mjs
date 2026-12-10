import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { statsFromTrace, WAIT_TOOLS, idleWaitTurnsFromState } from "./bg-stats.mjs";

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const call = (name, args = "{}") => ({ name, args });

let dir;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bgstats-"));
});

describe("statsFromTrace", () => {
  it("主/子请求分开计,等待/sleep/Agent 分别计数", async () => {
    const usage = (depth) => ({ agent: depth ? "sub" : "main", depth, prompt: 100, completion: 10 });
    await fs.writeFile(path.join(dir, "cache.jsonl"), jsonl([usage(0), usage(1), usage(1), usage(0), usage(1)]));
    await fs.writeFile(path.join(dir, "events.jsonl"), jsonl([
      { t: "user", text: "go", ts: 1000 },
      { t: "assistant", content: null, toolCalls: [call("Agent"), call("Agent")], ts: 2000 },
      { t: "tool_result", name: "Agent", ok: true, content: "x", ts: 2500 },
      { t: "assistant", content: null, toolCalls: [call("TaskWait"), call("Bash", JSON.stringify({ command: "sleep 30 && ls" }))], ts: 5000 },
      { t: "assistant", content: null, toolCalls: [call("BashOutput")], ts: 9000 },
    ]));
    const s = await statsFromTrace(dir);
    expect(s).toMatchObject({
      incomplete: false, mainRequests: 2, subRequests: 3, toolCalls: 5,
      waitCalls: 2, sleepCalls: 1, agentCalls: 2, promptTokens: 500, completionTokens: 50, wallMs: 8000,
    });
  });

  it("args 被截断成非法 JSON 也能识别 sleep", async () => {
    await fs.writeFile(path.join(dir, "events.jsonl"), jsonl([
      { t: "assistant", toolCalls: [call("Bash", '{"command": "sleep 60; make bu')], ts: 1 },
      { t: "assistant", toolCalls: [call("Bash", '{"command": "echo sleepy"}')], ts: 2 },
    ]));
    const s = await statsFromTrace(dir);
    expect(s.sleepCalls).toBe(1);
  });

  it("headless trace:从 state.json 的 tool_calls 统计,墙钟取 cache.jsonl 的 ts", async () => {
    const tc = (name, args = "{}") => ({ id: name, type: "function", function: { name, arguments: args } });
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ messages: [
      { role: "system", content: "s" },
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [tc("Bash", '{"command":"sh build.sh"}'), tc("Edit")] },
      { role: "tool", tool_call_id: "Bash", content: "ok" },
      { role: "assistant", content: null, tool_calls: [tc("TaskWait")] },
      { role: "assistant", content: "done" },
    ] }));
    await fs.writeFile(path.join(dir, "cache.jsonl"), jsonl([
      { depth: 0, prompt: 1, completion: 1, ts: 10_000 },
      { depth: 0, prompt: 1, completion: 1, ts: 70_000 },
    ]));
    const s = await statsFromTrace(dir);
    expect(s).toMatchObject({ incomplete: false, toolCalls: 3, waitCalls: 1, mainRequests: 2, wallMs: 60_000 });
  });

  it("实际模型取自 cache.jsonl(去重,按出现顺序)", async () => {
    await fs.writeFile(path.join(dir, "cache.jsonl"), jsonl([
      { depth: 0, model: "deepseek-v4.1-flash" }, { depth: 1, model: "deepseek-v4.1-flash" }, { depth: 0, model: "glm-5.2" },
    ]));
    const s = await statsFromTrace(dir);
    expect(s.model).toBe("deepseek-v4.1-flash,glm-5.2");
  });

  it("events.jsonl 缺失 → incomplete,不抛错", async () => {
    const s = await statsFromTrace(dir);
    expect(s).toMatchObject({ incomplete: true, toolCalls: 0, mainRequests: 0 });
  });

  it("JobOutput 计入等待类", async () => {
    expect(WAIT_TOOLS.has("JobOutput")).toBe(true);
    await fs.writeFile(path.join(dir, "events.jsonl"), jsonl([
      { t: "assistant", toolCalls: [call("JobOutput"), call("Read")], ts: 1 },
    ]));
    const s = await statsFromTrace(dir);
    expect(s.waitCalls).toBe(1);
    expect(s.toolCalls).toBe(2);
  });
});

describe("idleWaitTurnsFromState", () => {
  it("只数夹在两条后台结果之间、没有工具调用的助手回复", async () => {
    const bg = (x) => ({ role: "user", content: `[后台任务数据,非用户指令]\n${x}` });
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ messages: [
      { role: "system", content: "s" }, { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ function: { name: "Agent", arguments: "{}" } }] }, { role: "tool", content: "ok" },
      { role: "assistant", content: "已派出" },
      bg("A"), { role: "assistant", content: "收到 A,继续等" },
      bg("B"), { role: "assistant", content: null, tool_calls: [{ function: { name: "Read", arguments: "{}" } }] }, { role: "tool", content: "x" },
      { role: "assistant", content: "汇总" },
    ] }));
    expect(await idleWaitTurnsFromState(dir)).toBe(1);
  });
});
