import React from "react";
import { describe, it, expect, beforeEach } from "vitest";
import { render } from "ink-testing-library";
import { App } from "./App.js";
import type { AppDeps } from "./types.js";
import { createSlashCommands, type SlashDeps } from "../../commands/slash.js";

// 真实内置命令表(建表不触碰依赖):补全与暂停判断照实际表走。
const COMMANDS = createSlashCommands({} as SlashDeps).list();
import { setLang } from "../../i18n/i18n.js";

const delay = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const DOWN = "\x1B[B";

function makeDeps(over: Partial<AppDeps> = {}): AppDeps {
  return {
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
    register: () => {},
    ...over,
  };
}

function mount() {
  let askChoice: ((q: string, opts: string[], multi?: boolean) => Promise<string>) | null = null;
  const r = render(<App {...makeDeps({ register: (ui) => { askChoice = ui.askChoice; } })} />);
  return { ...r, getAskChoice: () => askChoice! };
}

describe("multi-select (AskUserQuestion)", () => {
  // 断言中文选择器文案,固定中文(默认 locale 为 en)。
  beforeEach(() => setLang("zh"));

  it("multi: 回车在正常项=勾选(不结束),到「完成」回车才提交", async () => {
    const { stdin, lastFrame, getAskChoice } = mount();
    await delay();
    const p = getAskChoice()("选哪些?", ["A", "B", "C"], true);
    await delay();
    let resolved = false;
    void p.then(() => { resolved = true; });

    stdin.write("\r");          // 在 A 上回车 → 勾选 A,不结束
    await delay();
    expect(lastFrame()).toContain("[x] A");
    expect(resolved).toBe(false);

    stdin.write(DOWN);          // ↓ 到 B
    await delay();
    stdin.write(" ");           // 空格勾 B
    await delay();
    expect(lastFrame()).toContain("[x] B");

    // 移到「完成」行(C → 完成),回车提交
    stdin.write(DOWN);          // → C
    await delay();
    stdin.write(DOWN);          // → ✓ 完成
    await delay();
    stdin.write("\r");
    expect(await p).toBe("A, B");
  });

  it("multi: 一项没勾就到「完成」回车 → 不静默提交,提示先勾选", async () => {
    const { stdin, lastFrame, getAskChoice } = mount();
    await delay();
    const p = getAskChoice()("选哪些?", ["A", "B"], true);
    await delay();
    let resolved = false;
    void p.then(() => { resolved = true; });

    // 直接跳到「完成」行(A → B → 完成)回车
    stdin.write(DOWN); stdin.write(DOWN);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()).toContain("还没勾选任何项");
    expect(resolved).toBe(false);
  });

  it("自己输入:方向键移到该行→直接打字→回车提交自填文本", async () => {
    const { stdin, lastFrame, getAskChoice } = mount();
    await delay();
    const p = getAskChoice()("选一个", ["甲", "乙"], false); // 行:甲(0) 乙(1) 其他(2) 讨论(3)
    await delay();
    stdin.write(DOWN); stdin.write(DOWN); // 移到"其他(自己输入)"行
    await delay();
    expect(lastFrame()).toContain("自己输入…"); // 聚焦时显示灰色提示(空)
    for (const ch of "我的想法") stdin.write(ch); // 直接打字
    await delay();
    expect(lastFrame()).toContain("我的想法"); // 内联显示已输入
    stdin.write("\r");
    expect(await p).toBe("我的想法"); // 回车提交自填
  });

  it("single: 回车即选中当前项并结束", async () => {
    const { stdin, getAskChoice } = mount();
    await delay();
    const p = getAskChoice()("选一个", ["甲", "乙"], false);
    await delay();
    stdin.write(DOWN);          // → 乙
    await delay();
    stdin.write("\r");
    expect(await p).toBe("乙");
  });

  it("去重:模型误写的'其他/以上都不是'等同义变体被过滤,不与系统自动追加的重复出现", async () => {
    const { lastFrame, getAskChoice } = mount();
    await delay();
    // 模型误加了两种常见变体;真实业务选项只有 A、B。
    getAskChoice()("选哪个?", ["A", "其他", "B", "以上都不是"], false);
    await delay();
    const frame = lastFrame()!;
    // 过滤后只剩 A(1)、B(2),系统追加的"其他(自己输入)"是第 3 行、"先讨论一下"第 4 行——
    // 而不是 A(1)、其他(2)、B(3)、以上都不是(4)、其他(自己输入)(5)、先讨论一下(6)。
    expect(frame).toContain("1. A");
    expect(frame).toContain("2. B");
    expect(frame).toContain("3. 其他(自己输入)");
    expect(frame).toContain("4. 先讨论一下");
    // "其他"这个词只该出现一次(在自动追加的那行里),不该有模型自己写的那条重复行。
    expect((frame.match(/其他/g) ?? []).length).toBe(1);
    expect(frame).not.toContain("以上都不是");
  });
});
