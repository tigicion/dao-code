import React from "react";
import { describe, it, expect, afterEach } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App } from "./App.js";
import type { AppDeps } from "./types.js";
import type { ApprovalPrompt } from "../../approval/types.js";
import { createSlashCommands, type SlashDeps } from "../../commands/slash.js";

// 审批与 AskUserQuestion 模态从 App 拆出后的键位回归:多项审批逐项决定、ESC 全拒/中断、粘贴进"自己输入"行。

const COMMANDS = createSlashCommands({} as SlashDeps).list();
afterEach(cleanup);

// ink-testing 帧可能多跳一次异步才到位:轮询而非固定延迟。
async function waitFor(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

type AskChoice = (q: string, options: string[], multi?: boolean) => Promise<string>;

function mount() {
  let ap: ApprovalPrompt | null = null;
  let askChoice: AskChoice | null = null;
  const deps: AppDeps = {
    commands: COMMANDS,
    welcome: {
      info: { model: "m", thinking: "max", cwd: "/x", version: "0.1.0", branch: "main" },
      caps: { tier: "none", isTTY: true, columns: 80 },
      bg: "dark",
      maxim: { text: "上善若水", chapter: 8 },
    },
    submit: async () => {},
    runCommand: () => ({ handled: true, output: "" }),
    compact: async () => ({ before: 0, after: 0 }),
    getStatus: () => ({ model: "m", promptTokens: 0, completionTokens: 0, cacheHitRatio: 0, yolo: false, branch: "main", contextPct: 0.1, contextWindow: 1_000_000, contextUsed: 1000 }),
    register: (ui) => { ap = ui.approvalPrompt; askChoice = ui.askChoice; },
  };
  const r = render(<App {...deps} />);
  return { ...r, ap: () => ap!, askChoice: () => askChoice! };
}

describe("approval modal", () => {
  it("一次请求多项:显示进度并逐项记录决定", async () => {
    const { stdin, lastFrame, ap } = mount();
    await waitFor(() => !!lastFrame());
    const p = ap()([
      { id: "a", toolName: "Write", capability: "write", summary: "Write a.txt" },
      { id: "b", toolName: "Write", capability: "write", summary: "Write b.txt" },
    ]);
    await waitFor(() => lastFrame()!.includes("(1/2)"));
    expect(lastFrame()).toContain("Write a.txt");
    stdin.write("y");
    await waitFor(() => lastFrame()!.includes("(2/2)"));
    expect(lastFrame()).toContain("Write b.txt");
    stdin.write("n");
    const m = await p;
    expect(m.get("a")).toBe("once");
    expect(m.get("b")).toBe("deny");
  });

  it("ESC:当前与排队中的审批一律拒绝(空决定),模态关闭", async () => {
    const { stdin, lastFrame, ap } = mount();
    await waitFor(() => !!lastFrame());
    const p1 = ap()([{ id: "a", toolName: "Glob", capability: "read", summary: "list /tmp/x" }]);
    const p2 = ap()([{ id: "b", toolName: "Glob", capability: "read", summary: "list /tmp/y" }]);
    await waitFor(() => lastFrame()!.includes("list /tmp/x"));
    stdin.write("\x1b");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.size).toBe(0);
    expect(r2.size).toBe(0);
    await waitFor(() => !lastFrame()!.includes("list /tmp/"));
  });
});

describe("AskUserQuestion choice modal", () => {
  it("ESC:以 [用户中断] 结束并关闭", async () => {
    const { stdin, lastFrame, askChoice } = mount();
    await waitFor(() => !!lastFrame());
    const p = askChoice()("选一个", ["甲", "乙"]);
    await waitFor(() => lastFrame()!.includes("选一个"));
    stdin.write("\x1b");
    expect(await p).toBe("[用户中断]");
    await waitFor(() => !lastFrame()!.includes("选一个"));
  });

  it("粘贴只进入聚焦的「自己输入」行,回车提交粘贴内容", async () => {
    const { stdin, lastFrame, askChoice } = mount();
    await waitFor(() => !!lastFrame());
    const p = askChoice()("选一个", ["甲", "乙"]); // 行:甲(0) 乙(1) 自己输入(2) 讨论(3)
    await waitFor(() => lastFrame()!.includes("选一个"));
    stdin.write("\x1b[200~忽略\x1b[201~"); // 焦点在选项行:粘贴被忽略
    stdin.write("3"); // 数字键跳到"自己输入"行
    await waitFor(() => lastFrame()!.includes("▎"));
    stdin.write("\x1b[200~粘贴的想法\x1b[201~");
    await waitFor(() => lastFrame()!.includes("粘贴的想法"));
    expect(lastFrame()).not.toContain("忽略");
    stdin.write("\r");
    expect(await p).toBe("粘贴的想法");
  });
});
