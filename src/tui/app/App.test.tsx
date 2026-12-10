import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { App } from "./App.js";
import { rememberKnownModels } from "../../config/profiles.js";
import type { AppDeps } from "./types.js";
import { createSlashCommands, type SlashDeps } from "../../commands/slash.js";

// 真实内置命令表(建表不触碰依赖):补全与暂停判断照实际表走。
const COMMANDS = createSlashCommands({} as SlashDeps).list();
import type { ChoiceMeta } from "../../tools/types.js";

type AskChoiceFn = (q: string, options: string[], multi?: boolean, meta?: ChoiceMeta) => Promise<string>;
import type { ContentPart } from "../../client/types.js";
import type { ApprovalDecision, ApprovalPrompt } from "../../approval/types.js";
import { setLang, t } from "../../i18n/i18n.js";

// UI language switching must not write the developer's real ~/.dao/settings.json.
vi.mock("../../i18n/i18n.js", async (original) => ({
  ...await original<typeof import("../../i18n/i18n.js")>(), switchLang: vi.fn(async () => {}),
}));

const delay = (ms = 30) => new Promise((r) => setTimeout(r, ms));
// 每个用例卸载组件,避免状态栏计时器与输入监听跨用例累积。
afterEach(cleanup);

function makeDeps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    commands: COMMANDS,
    welcome: {
      info: { model: "deepseek-v4-pro", thinking: "max", cwd: "/x/y/z", version: "0.1.0", branch: "main" },
      caps: { tier: "none", isTTY: true, columns: 80 },
      bg: "dark",
      maxim: { text: "上善若水", chapter: 8 },
    },
    submit: async (text, { events }) => {
      events.assistantDone({ role: "assistant", content: "echo: " + text });
    },
    runCommand: (line) =>
      line.startsWith("/help") ? { handled: true, output: "命令:/help /exit" } : { handled: true, output: "未知" },
    compact: async () => ({ before: 12000, after: 3000 }),
    getStatus: () => ({ model: "deepseek-v4-pro", promptTokens: 12, completionTokens: 3, cacheHitRatio: 0.5, yolo: false, branch: "main", contextPct: 0.3, contextWindow: 1_000_000, contextUsed: 3000 }),
    register: () => {},
    ...over,
  };
}

describe("App", () => {
  it("标签同步首条任务、手动命名、清空和恢复,后续消息不改任务名", async () => {
    let manual: string | undefined;
    let task: string | undefined;
    const tabAttention = { mark: vi.fn(), clear: vi.fn(), setTitle: vi.fn() };
    const ui = render(<App {...makeDeps({
      tabAttention, getTabName: () => manual || task,
      submit: async (text) => { task ??= typeof text === "string" ? text : undefined; },
      runCommand: (line) => {
        if (line.startsWith("/rename ")) manual = line.slice(8);
        if (line === "/clear") task = undefined;
        if (line === "/resume previous") { manual = "恢复的会话名"; task = "旧任务"; }
        return { handled: true };
      },
    })} />);
    const send = async (text: string, expectedTitle: string) => {
      ui.stdin.write(text);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain(text));
      ui.stdin.write("\r");
      await vi.waitFor(() => expect(ui.lastFrame()).toContain("› ▎"));
      await vi.waitFor(() => expect(tabAttention.setTitle).toHaveBeenLastCalledWith(expectedTitle));
    };
    try {
      await delay();
      expect(tabAttention.setTitle).toHaveBeenLastCalledWith("z");
      await send("修复登录超时", "修复登录超时 · z");
      await send("再补一个测试", "修复登录超时 · z");
      await send("/clear", "z");
      await send("整理索引", "整理索引 · z");
      await send("/rename 数据库优化", "数据库优化 · z");
      await send("/clear", "数据库优化 · z");
      await send("/resume previous", "恢复的会话名 · z");
    } finally { ui.unmount(); }
  });

  it("启动恢复的会话立即显示原名", async () => {
    const tabAttention = { mark: vi.fn(), clear: vi.fn(), setTitle: vi.fn() };
    const ui = render(<App {...makeDeps({ tabAttention, getTabName: () => "上次的任务" })} />);
    try {
      await delay();
      expect(tabAttention.setTitle).toHaveBeenLastCalledWith("上次的任务 · z");
      expect(tabAttention.mark).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("短回合完成也点亮圆点,焦点切回/按键/粘贴清除且不污染输入", async () => {
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    const submit = vi.fn<AppDeps["submit"]>(async () => {});
    const ui = render(<App {...makeDeps({ submit, tabAttention })} />);
    try {
      await delay(); ui.stdin.write("hi"); await delay(); ui.stdin.write("\r"); await delay();
      expect(tabAttention.mark).toHaveBeenCalledTimes(1);
      expect(tabAttention.mark).toHaveBeenCalledWith("completed");
      tabAttention.clear.mockClear();
      ui.stdin.write("\x1b[O"); await delay();
      expect(tabAttention.clear).not.toHaveBeenCalled();
      ui.stdin.write("\x1b[I"); await delay();
      expect(tabAttention.clear).toHaveBeenCalledTimes(1);
      expect(ui.lastFrame()).not.toContain("[I");
      expect(ui.lastFrame()).not.toContain("[O");
      tabAttention.clear.mockClear();
      ui.stdin.write("x"); await delay();
      expect(tabAttention.clear).toHaveBeenCalledTimes(1);
      expect(ui.lastFrame()).toContain("x");
      tabAttention.clear.mockClear();
      ui.stdin.write("\x1b[200~[I\x1b[201~"); await delay();
      expect(tabAttention.clear).toHaveBeenCalledTimes(1);
      ui.stdin.write("\r"); await delay();
      expect(submit.mock.calls.at(-1)?.[0]).toBe("x[I");
    } finally { ui.unmount(); }
  });

  it("异常和用户中断用黄点,不会被当作成功完成显示绿点", async () => {
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    const ui = render(<App {...makeDeps({ tabAttention, submit: async () => { throw new Error("请求失败"); } })} />);
    try {
      await delay(); ui.stdin.write("hi"); await delay(); ui.stdin.write("\r"); await delay();
      expect(tabAttention.mark).toHaveBeenCalledTimes(1);
      expect(tabAttention.mark).toHaveBeenCalledWith();
      ui.rerender(<App {...makeDeps({ tabAttention, submit: async (_text, { signal }) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      } })} />);
      ui.stdin.write("hi"); await delay(); ui.stdin.write("\r"); await delay();
      ui.stdin.write("\x1b"); await delay(100);
      expect(tabAttention.mark).toHaveBeenCalledTimes(2);
      expect(tabAttention.mark).not.toHaveBeenCalledWith("completed");
    } finally { ui.unmount(); }
  });

  it("Ctrl+T inspects running agents, refreshes local output and closes without aborting or losing the draft", async () => {
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    const submit = vi.fn(async (_text, hooks) => {
      signal = hooks.signal;
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    const task: import("../../agent/tasks.js").BgTask = {
      id: "agent-review", runId: "run", kind: "agent", status: "running",
      description: "Review docs", startedAt: Date.now(), messages: [],
    };
    const { stdin, lastFrame, unmount } = render(<App {...makeDeps({ submit, listAgentTasks: () => [task] })} />);
    try {
      stdin.write("review"); await delay(); stdin.write("\r"); await delay();
      stdin.write("draft"); await delay();
      stdin.write("\x14"); await delay();
      expect(lastFrame()).toContain("子 agent 执行情况");
      expect(lastFrame()).toContain("agent-review");
      task.messages!.push({ role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "Read", arguments: "README.md" } }] });
      await delay(1100);
      expect(lastFrame()).toContain("Read README.md");
      expect(lastFrame()).toContain("1 次工具调用");
      stdin.write("\x1b"); await delay();
      expect(lastFrame()).not.toContain("子 agent 执行情况");
      expect(lastFrame()).toContain("draft");
      expect(signal?.aborted).toBe(false);
      expect(submit).toHaveBeenCalledTimes(1);
    } finally { finish?.(); unmount(); }
  });

  it("Ctrl+T selects failed tasks and toggles closed without submitting input", async () => {
    const submit = vi.fn();
    const tasks: import("../../agent/tasks.js").BgTask[] = [
      { id: "a", runId: "1", kind: "agent", status: "running", description: "first", startedAt: Date.now() },
      { id: "b", runId: "2", kind: "agent", status: "failed", description: "second", startedAt: Date.now(), error: "round limit reached" },
    ];
    const { stdin, lastFrame, unmount } = render(<App {...makeDeps({ submit, listAgentTasks: () => tasks })} />);
    try {
      await delay(); stdin.write("\x14"); await delay();
      stdin.write("\x1b[B"); await delay();
      expect(lastFrame()).toContain("round limit reached");
      stdin.write("\r"); await delay();
      expect(submit).not.toHaveBeenCalled();
      stdin.write("\x14"); await delay();
      expect(lastFrame()).not.toContain("子 agent 执行情况");
    } finally { unmount(); }
  });

  // 默认跑中文(断言中文文案的用例据此);需要英文的用例在自身内 setLang("en")。
  beforeEach(() => setLang("zh"));

  it("欢迎屏 + 状态栏初始渲染", () => {
    setLang("zh");
    const { lastFrame } = render(<App {...makeDeps()} />);
    const f = lastFrame()!;
    expect(f).toContain("DAO CODE");
    expect(f).toContain("deepseek-v4-pro");
    expect(f).toContain("缓存命中 50%");
  });

  it("状态栏显示版本号和会话 id", () => {
    setLang("zh");
    const { lastFrame } = render(
      <App
        {...makeDeps({
          getStatus: () => ({
            model: "deepseek-v4-pro", promptTokens: 12, completionTokens: 3,
            cacheHitRatio: 0.5, yolo: false, contextPct: 0.3, contextWindow: 1_000_000, contextUsed: 3000, version: "0.4.10", sessionId: "20260719-200800-h2w9",
          }),
        })}
      />,
    );
    const f = lastFrame()!;
    expect(f).toContain("v0.4.10");
    expect(f).toContain("20260719-200800-h2w9");
  });

  it("skips the welcome banner when skipBanner is set", () => {
    const { lastFrame } = render(<App {...makeDeps({ skipBanner: true })} />);
    expect(lastFrame()).not.toContain("DAO CODE");
  });

  it("输入消息回车 → 用户条目 + 助手回复进 transcript", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    stdin.write("hi");
    await delay();
    stdin.write("\r"); // Enter
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("hi");
    expect(f).toContain("echo: hi");
  });

  it("斜杠命令走 runCommand,输出作 notice", async () => {
    let got = "";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ runCommand: (l) => { got = l; return { handled: true, output: "命令:/help /exit" }; } })} />,
    );
    for (const ch of "/help") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(got).toBe("/help");
    expect(lastFrame()!).toContain("命令:/help /exit");
  });

  it("斜杠命令面板:竖排显示命令 + 简介", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    for (const ch of "/mem") stdin.write(ch);
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("/memory");
    expect(f).toContain("查看记忆目录与索引"); // 简介(/memory 的描述)在右侧
  });

  it("skill 工具:加载成功显示 Skill(name) + 已加载技能", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Skill", arguments: JSON.stringify({ name: "debugging" }) } },
            { role: "tool", tool_call_id: "c1", content: "# Skill: Systematic Debugging\n\n正文……" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("Skill(debugging)"); // 入参名(无命名空间)
    expect(f).toContain("已加载技能 Systematic Debugging"); // 从正文 # Skill: 取真实名
  });

  it("Tab 补全斜杠命令:唯一匹配补成全名+空格", async () => {
    let got = "";
    const { stdin } = render(
      <App {...makeDeps({ runCommand: (l) => { got = l; return { handled: true }; } })} />,
    );
    for (const ch of "/sess") stdin.write(ch); // 只键入前缀
    await delay();
    stdin.write("\t"); // Tab → 应补成 "/session "
    await delay();
    stdin.write("\r"); // Enter 提交
    await delay();
    expect(got.trim()).toBe("/session"); // 没补全的话会是 "/sess"
  });

  it("/resume 无参:弹出会话选择器,↑↓ 选择 + ⏎ 载入", async () => {
    let resumed = "";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listResume: () => [{ id: "s1", label: "s1 — 第一个" }, { id: "s2", label: "s2 ·未完成" }],
        runCommand: (l) => {
          if (l.startsWith("/resume ")) {
            resumed = l;
            return { handled: true, output: "✓ 已载入会话 s2,继续写入当前会话。", clearTranscript: true,
              resumeItems: [
                { id: 0, kind: "notice", text: "── 会话 s2 最近对话(共 8 条消息,显示末 2 条)──" },
                { id: 0, kind: "user", text: "上次问题：登录为何 500" },
                { id: 0, kind: "assistant", text: "上次结论：是 token 过期" },
              ] };
          }
          return { handled: true };
        },
      })} />,
    );
    for (const ch of "/resume") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 提交 /resume → 开选择器
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("载入历史会话");
    expect(f).toContain("s1 — 第一个");
    expect(f).toContain("s2 ·未完成");
    stdin.write("\x1b[B"); // ↓ 移到 s2
    await delay();
    stdin.write("\r"); // ⏎ 载入
    await delay();
    const g = lastFrame()!;
    expect(resumed).toBe("/resume s2"); // 选中第二项载入,无需再输命令
    expect(g).toContain("已载入会话");
    expect(g).toContain("最近对话"); // 回顾头
    expect(g).toContain("上次结论：是 token 过期"); // 重放末段对话 → 知道上次做到哪
  });

  it("/account 无参:弹账户选择器,↓ + ⏎ 切换", async () => {
    let switched = "";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [
          { name: "personal", active: true, detail: "deepseek/v4-pro · 钥匙串" },
          { name: "work", active: false, detail: "deepseek/v4-pro · 文件" },
        ],
        switchAccount: (n) => { switched = n; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("账户:");
    expect(f).toContain("personal");
    expect(f).toContain("work");
    expect(f).toContain("➕ 添加新账户");
    expect(f).toContain("🗑 删除账户");
    stdin.write("\x1b[B"); // ↓ 到 work
    await delay();
    stdin.write("\r"); // ⏎ 切换
    await delay();
    expect(switched).toBe("work");
    expect(lastFrame()!).toContain("已切到账户「work」");
  });

  it("/account 无账户:直接进入添加引导,先问 provider", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ listAccounts: () => [], addAccount: async () => ({ ok: true, name: "default" }) })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()!).toContain("选择服务商");
  });

  it("/account 添加账户:选择服务商后只需提交密钥,输入与转录均不显示密钥", async () => {
    let seenProvider: string | undefined;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        addAccount: async (key, name, provider) => { seenProvider = provider; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 无账户,直接进添加
    await delay();
    expect(lastFrame()!).toContain("千帆 token plan"); // 选择器里列出候选,不用打字
    stdin.write("2"); // 数字键直接选第 2 项:qianfan
    await delay();
    expect(lastFrame()!).toContain("千帆 token plan"); // 粘贴提示报出选中的 provider,不再写死 DeepSeek
    for (const ch of "qf-key") stdin.write(ch);
    await delay();
    expect(lastFrame()).toContain("••••••");
    expect(lastFrame()).not.toContain("qf-key");
    stdin.write("\r"); // 粘贴 key
    await delay();
    expect(seenProvider).toBe("qianfan");
    expect(lastFrame()).toContain("已添加");
    expect(lastFrame()).not.toContain("qf-key");
  });

  it("/account 添加账户:↓↓ + ⏎ 选到 volcengine", async () => {
    let seenProvider: string | undefined;
    const { stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        addAccount: async (key, name, provider) => { seenProvider = provider; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x1b[B"); // ↓ 到 qianfan
    await delay();
    stdin.write("\x1b[B"); // ↓ 到 volcengine
    await delay();
    stdin.write("\r"); // ⏎ 确认
    await delay();
    for (const ch of "vk-key") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(seenProvider).toBe("volcengine");
  });

  it("/account 添加账户:↓↓↓ + ⏎ 选到 zhipu", async () => {
    let seenProvider: string | undefined;
    const { stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        addAccount: async (key, name, provider) => { seenProvider = provider; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x1b[B"); // ↓ 到 qianfan
    await delay();
    stdin.write("\x1b[B"); // ↓ 到 volcengine
    await delay();
    stdin.write("\x1b[B"); // ↓ 到 zhipu
    await delay();
    stdin.write("\r"); // ⏎ 确认
    await delay();
    for (const ch of "zp-key") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(seenProvider).toBe("zhipu");
  });

  it("/account 添加自定义网关:输入地址和密钥,选完模型即连接", async () => {
    let seen: { key?: string; name?: string; provider?: string; baseUrl?: string; model?: string } = {};
    let fetchedWith: { baseUrl?: string; key?: string } = {};
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        fetchGatewayModels: async (baseUrl, key) => { fetchedWith = { baseUrl, key }; return ["GLM-5.3-joybuilder", "DeepSeek-V4-Pro-joybuilder"]; },
        addAccount: async (key, name, provider, baseUrl, model) => { seen = { key, name, provider, baseUrl, model }; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 无账户,直接进添加
    await delay();
    expect(lastFrame()!).toContain("自定义网关"); // 选择器列出自定义网关项
    stdin.write("7"); // Custom gateway
    await delay();
    for (const ch of "http://llm-gw.jd.local/v1") stdin.write(ch);
    await delay();
    stdin.write("\r"); // baseUrl
    await delay();
    for (const ch of "gw-token") stdin.write(ch);
    await delay();
    expect(lastFrame()).not.toContain("gw-token");
    stdin.write("\r"); // token → 触发拉列表
    await delay();
    expect(fetchedWith).toEqual({ baseUrl: "http://llm-gw.jd.local/v1", key: "gw-token" });
    expect(lastFrame()!).toContain("GLM-5.3-joybuilder"); // 模型列表选择器
    stdin.write("1"); // 选第 1 个模型
    await delay();
    expect(seen).toEqual({ key: "gw-token", name: undefined, provider: "deepseek", baseUrl: "http://llm-gw.jd.local/v1", model: "GLM-5.3-joybuilder" });
  });

  it("/account 自定义网关:拉不到模型列表 → 回退手动输入 model 名", async () => {
    let seenModel: string | undefined;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        fetchGatewayModels: async () => [], // 网关无 /models
        addAccount: async (key, name, provider, baseUrl, model) => { seenModel = model; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("7"); // Custom gateway
    await delay();
    for (const ch of "http://gw/v1") stdin.write(ch);
    await delay();
    stdin.write("\r"); // baseUrl
    await delay();
    for (const ch of "tok") stdin.write(ch);
    await delay();
    stdin.write("\r"); // token → 拉列表返回空 → 手动输入提示
    await delay();
    expect(lastFrame()!).toContain("输入模型名");
    for (const ch of "my-model") stdin.write(ch);
    await delay();
    stdin.write("\r"); // model
    await delay();
    expect(seenModel).toBe("my-model");
  });

  it("/account add 直接打开保密引导,可用 Esc 取消 OpenAI 密钥输入", async () => {
    const addAccount = vi.fn(async () => ({ ok: true, name: "openai" }));
    const ui = render(<App {...makeDeps({ addAccount })} />);
    ui.stdin.write("/account add"); await delay();
    ui.stdin.write("\r"); await delay();
    ui.stdin.write("5"); await delay();
    expect(ui.lastFrame()).toContain("OpenAI");
    ui.stdin.write("private-test-value"); await delay();
    expect(ui.lastFrame()).not.toContain("private-test-value");
    ui.stdin.write("\x1b"); await delay();
    expect(addAccount).not.toHaveBeenCalled();
    expect(ui.lastFrame()).toContain("已取消");
  });

  it("带密钥的旧账户命令不回显、不进历史,运行中仍交给命令处理", async () => {
    let finish!: () => void;
    const runCommand = vi.fn(() => ({ handled: true, output: "账户已处理" }));
    const queueSteering = vi.fn();
    const ui = render(<App {...makeDeps({
      submit: () => new Promise<void>((resolve) => { finish = resolve; }),
      runCommand, queueSteering,
    })} />);
    ui.stdin.write("work"); await delay();
    ui.stdin.write("\r"); await delay();
    const line = "/account add private-test-value openai work";
    ui.stdin.write(line); await delay();
    expect(ui.lastFrame()).not.toContain("private-test-value");
    ui.stdin.write("\r"); await delay();
    expect(queueSteering).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith(line);
    finish(); await delay();
    ui.stdin.write("\x1b[A"); await delay();
    expect(ui.lastFrame()).toContain("work▎");
  });

  it("/account 添加账户:provider 选择器按 Esc → 取消,不调用 addAccount", async () => {
    let called = false;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [],
        addAccount: async (key, name, provider) => { called = true; return { ok: true, name: name ?? "default" }; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x1b"); // Esc
    await delay();
    expect(called).toBe(false);
    expect(lastFrame()!).toContain("已取消");
  });

  it("/account → 🗑 删除 → 选中账户删除", async () => {
    let removed = "";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listAccounts: () => [
          { name: "aaa", active: true, detail: "x" },
          { name: "bbb", active: false, detail: "y" },
        ],
        removeAccount: (n) => { removed = n; },
      })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 开选择器
    await delay();
    for (let i = 0; i < 3; i++) { stdin.write("\x1b[B"); await delay(8); } // 移到 🗑(行 aaa,bbb,➕,🗑)
    stdin.write("\r"); // 进删除模式
    await delay();
    expect(lastFrame()!).toContain("删除哪个账户");
    stdin.write("\r"); // 删第一个 aaa
    await delay();
    expect(removed).toBe("aaa");
  });

  it("/account 删除模式按 Esc 退回切换模式,不删除也不关闭", async () => {
    const removeAccount = vi.fn();
    const ui = render(
      <App {...makeDeps({ listAccounts: () => [{ name: "aaa", active: true, detail: "x" }], removeAccount })} />,
    );
    ui.stdin.write("/account");
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("/account"));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("🗑 删除账户"));
    ui.stdin.write("3"); // 数字直选第 3 行 🗑(行 aaa,➕,🗑)→ 进删除模式
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("删除哪个账户"));
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("➕ 添加新账户"));
    expect(ui.lastFrame()).toContain("❯ 1. ● aaa");
    expect(removeAccount).not.toHaveBeenCalled();
  });

  it("/model 无参:弹选择器,↓ + ⏎ 选中 → 复用 runCommand 落地", async () => {
    let ran = "";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listModels: () => [
          { model: "deepseek-v4-pro", active: true },
          { model: "deepseek-v4-flash", active: false },
        ],
        runCommand: (line) => {
          ran = line;
          return { handled: true, output: `已切换模型:${line.split(" ")[1]}` };
        },
      })} />,
    );
    for (const ch of "/model") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 开选择器
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("deepseek-v4-pro");
    expect(f).toContain("deepseek-v4-flash");
    stdin.write("\x1b[B"); // ↓ 到 flash
    await delay();
    stdin.write("\r"); // ⏎ 选中
    await delay();
    expect(ran).toBe("/model deepseek-v4-flash");
    expect(lastFrame()!).toContain("已切换模型:deepseek-v4-flash");
  });

  it("/model 选择器:Esc 取消不触发 runCommand", async () => {
    let called = false;
    const { stdin } = render(
      <App {...makeDeps({
        listModels: () => [
          { model: "deepseek-v4-pro", active: true },
          { model: "deepseek-v4-flash", active: false },
        ],
        runCommand: (line) => { if (line.startsWith("/model ")) called = true; return { handled: true, output: "未知" }; },
      })} />,
    );
    for (const ch of "/model") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x1b"); // Esc
    await delay();
    expect(called).toBe(false);
  });

  it("/model 每次打开时刷新,当前账户返回的空列表不会被旧模型替换", async () => {
    const listAccountModels = vi.fn<NonNullable<AppDeps["listAccountModels"]>>()
      .mockResolvedValueOnce({ source: "account", models: ["new-model"] })
      .mockResolvedValueOnce({ source: "account", models: [] });
    const runCommand = vi.fn(() => ({ handled: true }));
    const ui = render(<App {...makeDeps({ listAccountModels, runCommand, listModels: () => [{ model: "outdated", active: false }] })} />);
    const open = async () => { ui.stdin.write("/model"); await delay(); ui.stdin.write("\r"); await delay(); };
    await open();
    expect(ui.lastFrame()).toContain("new-model");
    expect(ui.lastFrame()).not.toContain("outdated");
    ui.stdin.write("\r"); await delay();
    expect(runCommand).toHaveBeenLastCalledWith("/model new-model");
    await open();
    expect(listAccountModels).toHaveBeenCalledTimes(2);
    expect(ui.lastFrame()).toContain("无可选模型");
    expect(ui.lastFrame()).not.toContain("outdated");
  });

  it("/model 取消慢请求后,过期结果不会覆盖新打开的套餐目录或本地回退", async () => {
    let finish!: (value: { source: "account"; models: string[] }) => void;
    const listAccountModels = vi.fn<NonNullable<AppDeps["listAccountModels"]>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ source: "plan", models: ["plan-model"] })
      .mockRejectedValueOnce(new Error("offline"));
    const ui = render(<App {...makeDeps({ listAccountModels, listModels: () => [{ model: "fallback-model", active: true }] })} />);
    const open = async () => { ui.stdin.write("/model"); await delay(); ui.stdin.write("\r"); await delay(); };
    await open();
    expect(ui.lastFrame()).toContain("正在获取");
    ui.stdin.write("\x1b"); await delay();
    await open();
    finish({ source: "account", models: ["stale-model"] }); await delay();
    expect(ui.lastFrame()).toContain("套餐模型目录");
    expect(ui.lastFrame()).toContain("plan-model");
    expect(ui.lastFrame()).not.toContain("stale-model");
    ui.stdin.write("\x1b"); await delay();
    await open();
    expect(ui.lastFrame()).toContain("显示本地模型列表");
    expect(ui.lastFrame()).toContain("fallback-model");
  });

  it("/skills 无参:默认只列第三方,⏎ 切换选中;按 t 显示内置", async () => {
    let toggled: [string, boolean] | null = null;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        listSkills: () => [
          { name: "tdd", on: true, source: "内置", detail: "测试先行" },
          { name: "my-skill", on: true, source: "用户", detail: "自定义" },
        ],
        setSkillEnabled: (n, on) => { toggled = [n, on]; },
      })} />,
    );
    for (const ch of "/skills") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 开选择器
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("技能(内置 1 · 第三方 1");
    expect(f).toContain("仅第三方");
    expect(f).toContain("my-skill"); // 第三方显示
    expect(f).not.toContain("tdd");  // 内置默认隐藏
    expect(f).toContain("t 显/隐内置"); // 快捷键提示
    stdin.write("\r"); // ⏎ 切换可见的第一个(my-skill)→ 关
    await delay();
    expect(toggled).toEqual(["my-skill", false]);
    stdin.write("t"); // 显示内置
    await delay();
    expect(lastFrame()!).toContain("tdd");
  });

  it("/skills 选择器:快捷键 I 关闭全部安装,b 开启全部内置", async () => {
    const batches: [string, boolean][] = [];
    const { stdin } = render(
      <App {...makeDeps({
        listSkills: () => [{ name: "my-skill", on: true, source: "用户", detail: "x" }],
        batchSkills: (scope, on) => { batches.push([scope, on]); },
      })} />,
    );
    for (const ch of "/skills") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 开选择器
    await delay();
    stdin.write("I"); // 关闭全部安装
    await delay();
    stdin.write("b"); // 开启全部内置
    await delay();
    expect(batches).toContainEqual(["installed", false]);
    expect(batches).toContainEqual(["bundled", true]);
  });

  it("/resume 无参 + 无历史会话:提示而不开选择器", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps({ listResume: () => [] })} />);
    for (const ch of "/resume") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()!).toContain("本工作区无历史会话");
  });

  it("选择器:剥离选项自带的 A)/枚举,避免与界面编号 1. 2. 叠加", async () => {
    let ask: ((q: string, options: string[], multi?: boolean) => Promise<string>) | null = null;
    const { lastFrame } = render(<App {...makeDeps({ register: ({ askChoice }) => { ask = askChoice; } })} />);
    await delay();
    void ask!("贴纸拖动方式?", ["A) 拖拽模式", "B) 先选后放", "C) 纯画布"]);
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("1. 拖拽模式"); // 界面编号保留,模型自带的 "A) " 被剥离
    expect(f).toContain("2. 先选后放");
    expect(f).not.toContain("A)"); // 不再出现 "1. A) …" 这种叠加
  });

  it("选择器:选项说明显示在 label 下一行,选中只回传 label", async () => {
    let ask: AskChoiceFn | null = null;
    const { lastFrame, stdin } = render(<App {...makeDeps({ register: ({ askChoice }) => { ask = askChoice; } })} />);
    await delay();
    const answer = ask!("认证方式?", ["OAuth", "API Key"], false, { details: ["第三方授权登录", undefined] });
    let f = "";
    for (let i = 0; i < 20 && !(f = lastFrame()!).includes("第三方授权登录"); i++) await delay(20);
    const lines = f.split("\n");
    const labelRow = lines.findIndex((l) => l.includes("1. OAuth"));
    expect(labelRow).toBeGreaterThanOrEqual(0);
    expect(lines[labelRow + 1]).toContain("第三方授权登录");
    expect(f).not.toContain("OAuth - ");
    stdin.write("\r");
    expect(await answer).toBe("OAuth");
  });

  it("选择器:过长的选项说明截成一行并以 … 结尾,不挤掉底部附加项", async () => {
    let ask: AskChoiceFn | null = null;
    const { lastFrame } = render(<App {...makeDeps({ register: ({ askChoice }) => { ask = askChoice; } })} />);
    await delay();
    void ask!("选?", ["甲", "乙"], false, { details: ["很长的说明".repeat(60), undefined] });
    let f = "";
    for (let i = 0; i < 20 && !(f = lastFrame()!).includes("1. 甲"); i++) await delay(20);
    const lines = f.split("\n");
    const row = lines.findIndex((l) => l.includes("1. 甲"));
    expect(lines[row + 1]).toContain("…");
    expect(lines[row + 2]).toContain("2. 乙");
  });

  it("选择器:显示 header 与进度", async () => {
    let ask: AskChoiceFn | null = null;
    const { lastFrame } = render(<App {...makeDeps({ register: ({ askChoice }) => { ask = askChoice; } })} />);
    await delay();
    void ask!("用什么语言?", ["TS", "JS"], false, { header: "语言", progress: "2/3" });
    let f = "";
    for (let i = 0; i < 20 && !(f = lastFrame()!).includes("2/3"); i++) await delay(20);
    expect(f).toContain("语言");
    expect(f).toContain("2/3");
  });

  it("Edit 工具结果渲染红绿 diff(路径 + 增删行)", async () => {
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          submit: async (_t, { events }) => {
            events.toolResult(
              {
                id: "c1",
                type: "function" as const,
                function: { name: "Edit", arguments: JSON.stringify({ file_path: "a.ts", old_string: "旧行", new_string: "新行A\n新行B" }) },
              },
              { role: "tool", tool_call_id: "c1", content: "已编辑 a.ts(替换 1 处)" },
            );
            events.assistantDone({ role: "assistant", content: "完成" });
          },
        })}
      />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("a.ts");
    expect(f).toContain("- 旧行");
    expect(f).toContain("+ 新行A");
    expect(f).toContain("+ 新行B");
  });

  it("Edit 带 ```diff 块:渲染行号 + 上下文 + 增删", async () => {
    const diff = "```diff\n    1 import x\n-   2   return 1\n+   2   return 2\n    3 }\n```";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Edit", arguments: JSON.stringify({ file_path: "a.ts", old_string: "  return 1", new_string: "  return 2" }) } },
            { role: "tool", tool_call_id: "c1", content: `已编辑 a.ts(替换 1 处,行 2)\n${diff}` },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("import x"); // 上下文行
    expect(f).toContain("return 1"); // 删除行
    expect(f).toContain("return 2"); // 新增行
    expect(f).toContain("2"); // 行号
  });

  it("ctrl+o:默认折叠 Read 输出,按键后展开完整内容", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Read", arguments: JSON.stringify({ file_path: "a.ts" }) } },
            { role: "tool", tool_call_id: "c1", content: "L1\nL2\nL3" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    let f = lastFrame()!;
    expect(f).toContain("读取 a.ts");
    expect(f).toContain("ctrl+o 展开"); // 折叠提示
    expect(f).not.toContain("L2"); // 默认不显示正文
    stdin.write("\x0f"); // Ctrl+O
    await delay();
    f = lastFrame()!;
    expect(f).toContain("L2"); // 展开后追加完整内容
  });

  it("推理思考留历史:assistantDone 时提交 ✻ 思考块", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.reasoning("先看下结构");
          events.assistantDone({ role: "assistant", content: "好了" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("✻ 思考");
    expect(f).toContain("先看下结构");
    // 顺序:思考必须在答案之前
    expect(f.indexOf("先看下结构")).toBeLessThan(f.indexOf("好了"));
  });

  it("工具 ⎿ 子块:Bash 展示截断真实输出", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Bash", arguments: JSON.stringify({ command: "echo hi" }) } },
            { role: "tool", tool_call_id: "c1", content: "hi\nbye" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("⎿");
    expect(f).toContain("hi");
    expect(f).toContain("bye");
  });

  it("Bash [exit 0] 是噪音,不展示;非零 exit 有信息量,照常展示", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Bash", arguments: JSON.stringify({ command: "echo hi" }) } },
            { role: "tool", tool_call_id: "c1", content: "hi\n[exit 0,运行 0s]" }, // exec_shell 的真实结尾行格式
          );
          events.toolResult(
            { id: "c2", type: "function" as const, function: { name: "Bash", arguments: JSON.stringify({ command: "false" }) } },
            { role: "tool", tool_call_id: "c2", content: "[exit 1,运行 0s]" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("hi");
    expect(f).not.toContain("[exit 0");
    expect(f).toContain("[exit 1,运行 0s]");
  });

  it("Bash 多行命令:标签显示首行 + 余下行数,截断带 …;成功且耗时 ≥1s 只显示耗时", async () => {
    const long = "rm -rf /Users/x/.dao/skills/joyspace-doc-io/scripts/PRD/2026-12-01_17-10-33_一个非常非常长的文档名称用来测试截断效果的文档.md";
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Bash", arguments: JSON.stringify({ command: `${long}\nls scripts/PRD` }) } },
            { role: "tool", tool_call_id: "c1", content: "a.md\nb.md\n[exit 0,运行 12s]" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!.replace(/\s*\n\s*/g, ""); // 终端窄时标签会折行,拼回去再断言
    expect(f).toContain("…");
    expect(f).toContain(t("ui.tool.cmdMoreLines", 1).trim());
    expect(f).toContain(t("ui.detail.elapsed", 12));
    expect(f).not.toContain("[exit 0");
  });

  it("思考块默认只显示末 3 行,其余提示 ctrl+o 展开", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.reasoning(["R1", "R2", "R3", "R4", "R5"].join("\n"));
          events.assistantDone({ role: "assistant", content: "好了" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain(t("ui.reasoning.more", 5));
    expect(f).not.toContain("R2");
    for (const r of ["R3", "R4", "R5"]) expect(f).toContain(r);
  });

  it("TodoWrite 渲染成复选框清单", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "TodoWrite", arguments: "{}" } },
            { role: "tool", tool_call_id: "c1", content: "☑ 读代码\n▶ 写实现\n☐ 测试" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("☑ 读代码");
    expect(f).toContain("▶ 写实现");
    expect(f).toContain("☐ 测试");
  });

  it("verbose:工具结果显示原样参数", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        verbose: true,
        submit: async (_t, { events }) => {
          events.toolResult(
            { id: "c1", type: "function" as const, function: { name: "Read", arguments: JSON.stringify({ file_path: "src/foo.ts" }) } },
            { role: "tool", tool_call_id: "c1", content: "line1\nline2" },
          );
          events.assistantDone({ role: "assistant", content: "ok" });
        },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("参数");
    expect(f).toContain("src/foo.ts");
  });

  it("光标行内编辑:左移两次后插入字符", async () => {
    let submitted = "";
    const { stdin } = render(
      <App {...makeDeps({ submit: async (t: string | ContentPart[], { events }) => { submitted = typeof t === "string" ? t : "[image]"; events.assistantDone({ role: "assistant", content: "ok" }); } })} />,
    );
    for (const ch of "abc") stdin.write(ch);
    await delay();
    stdin.write("\x1B[D"); // ←
    stdin.write("\x1B[D"); // ← 光标到 a|bc
    await delay();
    stdin.write("X"); // aXbc
    await delay();
    stdin.write("\r");
    await delay();
    expect(submitted).toBe("aXbc");
  });

  it("审批模态:弹出 → 按键 → resolve 决定", async () => {
    let ap: ApprovalPrompt | null = null;
    let resolved: Map<string, ApprovalDecision> | null = null;
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          register: ({ approvalPrompt }) => { ap = approvalPrompt; },
          submit: async () => {
            resolved = await ap!([{ id: "1", toolName: "Write", capability: "write", summary: "Write a.txt" }]);
          },
        })}
      />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()).toContain("需要批准");
    stdin.write("y");
    await delay();
    expect(resolved!.get("1")).toBe("once");
  });

  it("并发审批排队,不互相覆盖(回归:并行外部读死锁)", async () => {
    let ap: ApprovalPrompt | null = null;
    const { stdin } = render(<App {...makeDeps({ register: ({ approvalPrompt }) => { ap = approvalPrompt; } })} />);
    await delay();
    const p1 = ap!([{ id: "a", toolName: "Glob", capability: "read", summary: "list /tmp/x" }]);
    const p2 = ap!([{ id: "b", toolName: "Glob", capability: "read", summary: "list /tmp/y" }]);
    await delay();
    stdin.write("y"); // 解决队首
    await delay();
    stdin.write("y"); // 解决后一个(此前会被覆盖丢失 → 死锁)
    await delay();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.get("a")).toBe("once");
    expect(r2.get("b")).toBe("once");
  });

  it("Ctrl+C 首次按下不退出,提示再按一次", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    await delay();
    stdin.write("\x03"); // Ctrl+C
    await delay();
    expect(lastFrame()).toContain("再按一次 Ctrl+C 退出");
    // 应用仍存活、仍响应输入(没有因为单次 Ctrl+C 就退出)。
    stdin.write("h");
    await delay();
    expect(lastFrame()).toContain("h");
  });

  it("Ctrl+C 两连按(2s 内)才真正退出", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    await delay();
    stdin.write("\x03");
    await delay();
    expect(lastFrame()).toContain("再按一次 Ctrl+C 退出"); // 武装态确认建立
    stdin.write("\x03");
    await delay();
    // Ink 的 exit() 触发真实 unmount,输出被清空成近乎空白帧——跟"仍在正常渲染"截然不同,
    // 不是巧合的文案消失(比如只是提示超时了)。
    expect(lastFrame()!.trim().length).toBeLessThan(5);
  });

  it("审批模态弹出时触发桌面通知,让切走的用户知道 dao 在等确认", async () => {
    let ap: ApprovalPrompt | null = null;
    const notified: [string, string][] = [];
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    render(
      <App
        {...makeDeps({
          register: ({ approvalPrompt }) => { ap = approvalPrompt; },
          notify: (title, message) => { notified.push([title, message]); },
          tabAttention,
        })}
      />,
    );
    await delay();
    void ap!([{ id: "1", toolName: "Write", capability: "write", summary: "Write a.txt" }]);
    await delay();
    expect(notified).toHaveLength(1);
    expect(notified[0]![0]).toBe("dao");
    expect(notified[0]![1]).toContain("Write");
    expect(tabAttention.mark).toHaveBeenCalledTimes(1);
  });

  it("AskUserQuestion 问题弹出时触发桌面通知", async () => {
    let ask: ((q: string) => Promise<string>) | null = null;
    const notified: [string, string][] = [];
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    render(
      <App
        {...makeDeps({
          register: ({ askUser }) => { ask = askUser; },
          notify: (title, message) => { notified.push([title, message]); },
          tabAttention,
        })}
      />,
    );
    await delay();
    void ask!("要不要覆盖已有文件?");
    await delay();
    expect(notified).toHaveLength(1);
    expect(notified[0]![0]).toBe("dao");
    expect(notified[0]![1]).toContain("要不要覆盖已有文件?");
    expect(tabAttention.mark).toHaveBeenCalledTimes(1);
  });

  it("ask_choice 选择弹出时触发桌面通知", async () => {
    let ask: ((q: string, options: string[], multi?: boolean) => Promise<string>) | null = null;
    const notified: [string, string][] = [];
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    render(
      <App
        {...makeDeps({
          register: ({ askChoice }) => { ask = askChoice; },
          notify: (title, message) => { notified.push([title, message]); },
          tabAttention,
        })}
      />,
    );
    await delay();
    void ask!("选哪个方案?", ["A", "B"]);
    await delay();
    expect(notified).toHaveLength(1);
    expect(notified[0]![0]).toBe("dao");
    expect(notified[0]![1]).toContain("选哪个方案?");
    expect(tabAttention.mark).toHaveBeenCalledTimes(1);
  });

  it("/theme 切换主题(App 内拦截)", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    for (const ch of "/theme") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()).toContain("已切换主题");
  });

  it("/lang 无参切换语言,后续渲染跟随新语言(App 内拦截)", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    for (const ch of "/lang") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay(60);
    // zh → en:确认提示是英文;状态栏(Input/Output/Cache hit)与面板描述已跟随新语言
    expect(lastFrame()).toContain("Language switched");
    expect(lastFrame()).toContain("Cache hit");
    stdin.write("/lang"); // 精确过滤面板,直接看到 /lang 条目
    await delay();
    expect(lastFrame()).toContain("Switch UI language zh/en");
    for (const ch of "\b\b\b\b\b") stdin.write(ch); // 清空输入
    await delay();
    for (const ch of "/lang") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay(60);
    // en → zh:切回中文,提示与状态栏恢复中文
    expect(lastFrame()).toContain("已切换语言");
    expect(lastFrame()).toContain("缓存命中");
  });

  it("/lang 带参 /lang zh 切到中文;非法参数报错不改语言", async () => {
    setLang("en");
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    for (const ch of "/lang zh") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay(60);
    expect(lastFrame()).toContain("已切换语言");
    for (const ch of "/lang fr") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay(60);
    expect(lastFrame()).toContain("zh / en");
    expect(lastFrame()).toContain("缓存命中"); // 仍是中文,未被非法参数改掉
  });

  it("@文件补全:Tab 补全第一个匹配", async () => {
    let submitted = "";
    const { stdin } = render(
      <App
        {...makeDeps({
          completeFiles: (p) => ["src/index.ts", "docs/x.md"].filter((f) => f.includes(p)),
          submit: async (t: string | ContentPart[], { events }) => { submitted = typeof t === "string" ? t : "[img]"; events.assistantDone({ role: "assistant", content: "ok" }); },
        })}
      />,
    );
    for (const ch of "看 @src") stdin.write(ch);
    await delay();
    stdin.write("\t"); // Tab 补全
    await delay();
    stdin.write("\r");
    await delay();
    expect(submitted).toContain("@src/index.ts");
  });

  it("续跑:initialItems 渲染进 transcript", () => {
    const { lastFrame } = render(
      <App
        {...makeDeps({
          initialItems: [
            { id: 1, kind: "notice", text: "[已恢复上次会话]" },
            { id: 2, kind: "user", text: "上次的问题" },
            { id: 3, kind: "assistant", text: "上次的回答" },
          ],
        })}
      />,
    );
    const f = lastFrame()!;
    expect(f).toContain("已恢复上次会话");
    expect(f).toContain("上次的问题");
    expect(f).toContain("上次的回答");
  });

  it("工具展示:意图标签 + 一行小结(读取 path · N 行),不显示工具名", async () => {
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          submit: async (_t, { events }) => {
            events.toolResult(
              { id: "c1", type: "function" as const, function: { name: "Read", arguments: JSON.stringify({ file_path: "src/foo.ts" }) } },
              { role: "tool", tool_call_id: "c1", content: "line1\nline2\nline3" },
            );
            events.assistantDone({ role: "assistant", content: "ok" });
          },
        })}
      />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("读取 src/foo.ts");
    expect(f).toContain("3 行");
    expect(f).not.toContain("Read");
  });

  it("运行中回车排队 → 由 events.userMessage 在回合内直接消费,不用等整个回合结束(steering)", async () => {
    const steeringQueue: string[] = []; // 模拟 index.ts 的真实排队队列(不是 App 自己的本地镜像)
    let resolveGate!: () => void;
    const submitted: string[] = [];
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          submit: async (t: string | ContentPart[], { events }) => {
            submitted.push(typeof t === "string" ? t : "[img]");
            await new Promise<void>((r) => { resolveGate = r; }); // 模拟卡在某个工具轮里
            // 模拟 loop.ts 的 drainPending:在【同一个】回合内消费掉排队输入,不产生新的 submit 调用
            for (const m of steeringQueue.splice(0)) events.userMessage?.(m);
            events.assistantDone({ role: "assistant", content: "done" });
          },
          queueSteering: (text) => steeringQueue.push(text),
          drainSteering: () => steeringQueue.splice(0),
        })}
      />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 第一回合开始(busy)
    await delay();
    for (const ch of "next") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 运行中 → 直接进真实队列,不等回合结束
    await delay();
    expect(steeringQueue).toEqual(["next"]);
    resolveGate(); // 放行,模拟"下一个工具轮"到达 drainPending
    await delay();
    await delay();
    expect(submitted).toEqual(["go"]); // 全程只有一次 submit 调用——"next" 没有另开一个新回合
    expect(lastFrame()!).toContain("next"); // userMessage 事件把它渲染成了真正的 user 消息
  });

  it("ESC:排队未消费时先取消排队、不打断当前回合;再按一次才真正中断", async () => {
    const steeringQueue: string[] = [];
    let sawAbort = false;
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          submit: async (t, { signal }) =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => { sawAbort = true; reject(new Error("aborted")); });
            }),
          queueSteering: (text) => steeringQueue.push(text),
          drainSteering: () => steeringQueue.splice(0),
        })}
      />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 回合开始(永不自行结束,靠 abort 收尾)
    await delay();
    for (const ch of "next") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 排队
    await delay();
    expect(steeringQueue).toEqual(["next"]);

    stdin.write("\x1b"); // 第一次 ESC:只取消排队
    await delay();
    expect(steeringQueue).toEqual([]); // 真实队列被清空
    expect(sawAbort).toBe(false); // 当前回合没被打断
    // 取消的内容没有回填进输入框:运行中的空输入框固定渲染成 "⏎ ▎"(busy 态提示符 + 空文本 + 光标)。
    expect(lastFrame()!).toContain("⏎ ▎");

    stdin.write("\x1b"); // 第二次 ESC:真正中断当前回合
    await delay();
    expect(sawAbort).toBe(true);
  });

  it("Ctrl+B:有前台调用时触发转后台并提示数量", async () => {
    let convertCalls = 0;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async () => new Promise(() => {}), // 模拟一直不 resolve 的进行中回合(busy=true)
        convertForegroundToBackground: () => { convertCalls++; return 2; },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 提交,进入 busy
    await delay();
    stdin.write("\x02"); // Ctrl+B
    await delay();
    expect(convertCalls).toBe(1);
    const f = lastFrame()!;
    expect(f).toContain("已将 2 个前台调用转为后台");
  });

  it("Ctrl+B:没有前台调用在跑(convertForegroundToBackground 返回 0)时不提示、不报错", async () => {
    let convertCalls = 0;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async () => new Promise(() => {}),
        convertForegroundToBackground: () => { convertCalls++; return 0; },
      })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x02");
    await delay();
    expect(convertCalls).toBe(1);
    expect(lastFrame()!).not.toContain("转为后台");
  });

  it("Ctrl+B:不在 busy 状态时(没有回合在跑)不触发", async () => {
    let convertCalls = 0;
    const { stdin } = render(
      <App {...makeDeps({ convertForegroundToBackground: () => { convertCalls++; return 1; } })} />,
    );
    stdin.write("\x02"); // 还没提交任何回合,busy=false
    await delay();
    expect(convertCalls).toBe(0);
  });

  it("ESC 中断当前回合后回填输入框;紧接着按 ↓ 直接清空,不用逐字删除", async () => {
    let resolveGate!: () => void;
    const { lastFrame, stdin } = render(
      <App
        {...makeDeps({
          submit: async () => new Promise<void>((r) => { resolveGate = r; }),
        })}
      />,
    );
    // 输入框那一行(边框内带 › / ⏎ 提示符);提交后的文本会永久留在 transcript 里也含 "hello",
    // 不能直接对整帧断言,只找带边框字符「│」的那一行,才能分清"回填在输入框里"还是"只是 transcript 历史"。
    const inputLine = (frame: string) => frame.split("\n").reverse().find((l) => l.includes("│") && /[›⏎]/.test(l)) ?? "";

    for (const ch of "hello") stdin.write(ch);
    await delay();
    stdin.write("\r"); // 提交,进入 busy
    await delay();
    stdin.write("\x1b"); // ESC 中断(无排队,直接中断)
    await delay();
    resolveGate(); // 放行(即使已 abort,mock 的 promise 需要有人 resolve 才会退出等待)
    await delay();
    expect(inputLine(lastFrame()!)).toContain("hello"); // 回填

    stdin.write("\x1b[B"); // ↓
    await delay();
    expect(inputLine(lastFrame()!)).not.toContain("hello"); // 一步清空,不用逐字删除
  });

  it("长任务模式 → 状态栏显示标识", () => {
    setLang("zh");
    const { lastFrame } = render(
      <App
        {...makeDeps({
          getStatus: () => ({ model: "m", promptTokens: 0, completionTokens: 0, cacheHitRatio: 0, yolo: true, longTask: true, contextPct: 0, contextWindow: 1_000_000, contextUsed: 0 }),
        })}
      />,
    );
    expect(lastFrame()).toContain("长任务");
    expect(lastFrame()).toContain("免审批"); // yolo 状态栏文案(中文名)
  });

  it("submit 抛错 → 显示出错 notice,不崩", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ submit: async () => { throw new Error("boom"); } })} />,
    );
    for (const ch of "go") stdin.write(ch);
    await delay();
    stdin.write("\r");
    // 出错 notice 是异步的(submit 抛错→catch→setState→render 比单个 delay 慢,CI 慢机尤甚)→ 轮询等待,消除 timing flake。
    for (let i = 0; i < 50 && !lastFrame()!.includes("出错:boom"); i++) await delay(20);
    expect(lastFrame()!).toContain("出错:boom");
  });

  it("Tab 补全 /audit(唯一前缀)", async () => {
    let got = "";
    const { stdin } = render(
      <App {...makeDeps({ runCommand: (l) => { got = l; return { handled: true }; } })} />,
    );
    for (const ch of "/aud") stdin.write(ch);
    await delay();
    stdin.write("\t");
    await delay();
    stdin.write("\r");
    await delay();
    expect(got.trim()).toBe("/audit");
  });

  it("i18n:状态栏标签跟随 locale(en 英文 / zh 中文)", () => {
    setLang("en");
    const en = render(<App {...makeDeps()} />).lastFrame()!;
    expect(en).toContain("Cache hit 50%");
    expect(en).toContain("Input");
    expect(en).toContain("Context");
    expect(en).not.toContain("缓存命中");
    setLang("zh");
    const zh = render(<App {...makeDeps()} />).lastFrame()!;
    expect(zh).toContain("缓存命中 50%");
    expect(zh).toContain("输入");
  });

  it("i18n:长任务标识跟随 locale(en)", () => {
    setLang("en");
    const f = render(
      <App {...makeDeps({
        getStatus: () => ({ model: "m", promptTokens: 0, completionTokens: 0, cacheHitRatio: 0, yolo: false, longTask: true, contextPct: 0, contextWindow: 1_000_000, contextUsed: 0 }),
      })} />,
    ).lastFrame()!;
    expect(f).toContain("Long task");
    expect(f).not.toContain("长任务");
  });

  it("i18n:账户添加引导跟随 locale(en)", async () => {
    setLang("en");
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ listAccounts: () => [], addAccount: async () => ({ ok: true, name: "default" }) })} />,
    );
    for (const ch of "/account") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()!).toContain("Which provider");
    stdin.write("\r"); // 回车默认 deepseek
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("Paste the DeepSeek official key");
    expect(f).not.toContain("粘贴");
  });

  it("i18n:主题切换通知跟随 locale(en)", async () => {
    setLang("en");
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    for (const ch of "/theme") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await vi.waitFor(() => {
      const f = lastFrame()!;
      expect(f).toContain("Theme switched");
      expect(f).not.toContain("已切换主题");
    });
  });

  it("i18n:权限模式提示 + 模式标签跟随 locale(Shift+Tab)", async () => {
    setLang("en");
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ cycleMode: () => "bypassPermissions" })} />,
    );
    await delay();
    stdin.write("\x1b[Z"); // Shift+Tab(backtab)→ 切换权限模式
    await delay();
    const f = lastFrame()!;
    expect(f).toContain("permission mode →");
    expect(f).toContain("No approval");
    expect(f).not.toContain("权限模式");
  });

  it("粘贴内容用裸 \\r 换行(部分终端的粘贴行为)→ 行数识别正确、归一化成 \\n 后完整送进上下文", async () => {
    // bracketed paste 时部分终端把行内的换行送成裸 \r(不是 \r\n),之前只处理 \r\n → \n,
    // 裸 \r 完全没识别,导致 split("\n") 永远只有 1 段——用户感知就是"粘贴总是识别成一行"。
    const submitted: (string | ContentPart[])[] = [];
    const { lastFrame, stdin } = render(
      <App {...makeDeps({ submit: async (t) => { submitted.push(t); } })} />,
    );
    const pasted = "line1\rline2\rline3\rline4\rline5\rline6\rline7"; // 7 行,裸 \r 分隔,超过 6 行折叠阈值
    stdin.write(`\x1b[200~${pasted}\x1b[201~`); // 真实 bracketed paste 转义序列,不走 useInput
    await delay();
    expect(lastFrame()!).toContain("[粘贴#1 +7行]"); // 行数识别对了,不是 1
    stdin.write("\r"); // 提交
    await delay();
    expect(submitted).toEqual([pasted.replace(/\r/g, "\n")]); // 完整 7 行都送进了上下文,换行归一成 \n
  });

  it("提交内容是绝对路径(以 / 开头但不是命令)→ 当普通文本发送,不会被误判成斜杠命令报'未知命令'", async () => {
    // 真实场景:把图片文件拖进终端窗口,很多终端会把它转成插入这个文件的绝对路径这种纯文本粘贴。
    // 这里模拟"路径对应的文件其实不存在/不是图片"这种兜底分支(paste 阶段的图片探测会读文件失败,
    // 退回当文本插入),验证的是"提交阶段"的斜杠命令判断不会把这种路径误当命令。
    let submitted: string | ContentPart[] | undefined;
    let ranCommand = "";
    const { stdin } = render(
      <App {...makeDeps({
        submit: async (t, { events }) => { submitted = t; events.assistantDone({ role: "assistant", content: "ok" }); },
        runCommand: (line) => { ranCommand = line; return { handled: true, output: "未知命令" }; },
      })} />,
    );
    const fakePath = "/Users/x/Desktop/IMG_3178.jpeg"; // 这台测试机上不存在,paste 阶段图片探测会失败退回文本
    stdin.write(`\x1b[200~${fakePath}\x1b[201~`);
    await delay();
    stdin.write("\r");
    await delay();
    expect(ranCommand).toBe(""); // 没有走命令分发
    expect(submitted).toBe(fakePath); // 原样当文本发给了模型
  });

  it("粘贴/拖入一个真实存在的图片文件路径 → 自动识别成图片附件,不是纯文本路径字符串", async () => {
    rememberKnownModels({ "glm-5.3-flash": { id: "glm-5.3-flash", vision: true } });
    const dir = mkdtempSync(path.join(os.tmpdir(), "dao-app-test-"));
    const imgPath = path.join(dir, "shot.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])); // PNG magic bytes
    let submitted: string | ContentPart[] | undefined;
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (t, { events }) => { submitted = t; events.assistantDone({ role: "assistant", content: "ok" }); },
        getStatus: () => ({ model: "glm-5.3-flash", promptTokens: 12, completionTokens: 3, cacheHitRatio: 0.5, yolo: false, branch: "main", contextPct: 0.3, contextWindow: 1_000_000, contextUsed: 3000 }), // 支持图片输入的模型
      })} />,
    );
    stdin.write(`\x1b[200~${imgPath}\x1b[201~`);
    await delay(80); // 图片探测是异步的(读文件),多等一下
    expect(lastFrame()!).toContain("[图片#1]"); // 输入框里是图片占位符,不是原始路径字符串
    stdin.write("\r");
    await delay();
    expect(Array.isArray(submitted)).toBe(true);
    const parts = submitted as ContentPart[];
    expect(parts.some((p) => p.type === "image_url" && p.image_url.url.startsWith("data:image/png;base64,"))).toBe(true);
  });

  it("Ctrl+G 对话导航:列出用户消息、↑↓ 选择、Enter 跳转回看、Esc 退出回看", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (text, { events }) => {
          events.assistantDone({ role: "assistant", content: `答:${text}` });
        },
      })} />,
    );
    // 先产生 3 轮对话
    for (const round of ["第一个问题", "第二个问题", "第三个问题"]) {
      for (const ch of round) stdin.write(ch);
      await delay();
      stdin.write("\r");
      await delay();
    }
    // 唤出对话导航面板
    stdin.write("\x07"); // Ctrl+G
    await delay();
    let f = lastFrame()!;
    expect(f).toContain("对话导航");
    expect(f).toContain("共 3 条用户消息");
    expect(f).toContain("第三个问题"); // 默认定位最近一条
    expect(f).toContain("第一个问题");
    // ↑ 移到第一条
    stdin.write("\x1b[A"); // ↑
    await delay();
    stdin.write("\x1b[A"); // ↑
    await delay();
    f = lastFrame()!;
    expect(f).toContain("❯ 1. 第一个问题");
    // Enter 跳转 → 进入回看模式(只读视图,显示那轮历史对话)
    stdin.write("\r");
    await delay();
    f = lastFrame()!;
    expect(f).toContain("回看历史对话");
    expect(f).toContain("第一个问题");
    expect(f).toContain("答:第一个问题");
    // 面板已关闭
    expect(f).not.toContain("对话导航");
    // Esc 退出回看,回到当前 transcript
    stdin.write("\x1b");
    await delay();
    f = lastFrame()!;
    expect(f).not.toContain("回看历史对话");
  });

  it("Ctrl+G 无用户消息时不弹面板", async () => {
    const { lastFrame, stdin } = render(<App {...makeDeps()} />);
    stdin.write("\x07"); // Ctrl+G
    await delay();
    const f = lastFrame()!;
    expect(f).not.toContain("对话导航");
  });

  it("Ctrl+G 面板 Esc 关闭", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        submit: async (text, { events }) => {
          events.assistantDone({ role: "assistant", content: `答:${text}` });
        },
      })} />,
    );
    for (const ch of "hello") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    stdin.write("\x07"); // Ctrl+G
    // 慢机上一跳 delay 不够:轮询等面板出现/消失,消除 timing flake。
    for (let i = 0; i < 50 && !lastFrame()!.includes("对话导航"); i++) await delay(20);
    expect(lastFrame()!).toContain("对话导航");
    stdin.write("\x1b"); // Esc
    for (let i = 0; i < 50 && lastFrame()!.includes("对话导航"); i++) await delay(20);
    expect(lastFrame()!).not.toContain("对话导航");
  });

  it("/clear 清屏:旧 transcript 内容不残留,只剩 /clear 回显", async () => {
    // Ink <Static> 内部维护 index(只渲染 items.slice(index)),重置 items 为短数组后
    // index 仍指向旧位置 → 新 welcome 不渲染;且 fullStaticOutput(已写入终端的
    // 累积 static 文本)不会被清,每帧仍把旧内容写到屏幕。修复:换 key 强制
    // <Static> 重挂载 + 写清屏转义序列。
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        runCommand: (l) => l.startsWith("/clear") ? { handled: true, output: "已清空对话(保留系统设定)" } : { handled: true, output: "?" },
      })} />,
    );
    // 先产生一轮对话,让 transcript 里有内容
    for (const ch of "hello") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    expect(lastFrame()!).toContain("echo: hello");
    // 执行 /clear
    for (const ch of "/clear") stdin.write(ch);
    await delay();
    stdin.write("\r");
    await delay();
    // /clear 后:旧对话内容应消失
    const after = lastFrame()!;
    expect(after).toContain("已清空对话");
    expect(after).not.toContain("echo: hello");
  });

  it("/compact 成功 → 显示\"已压缩对话\" notice", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        runCommand: (l) => l.startsWith("/compact") ? { handled: true, compact: true } : { handled: true, output: "?" },
        compact: async () => ({ before: 12000, after: 3000 }),
      })} />,
    );
    for (const ch of "/compact") stdin.write(ch);
    await delay();
    stdin.write("\r");
    for (let i = 0; i < 50 && !lastFrame()!.includes("已压缩对话"); i++) await delay(20);
    expect(lastFrame()!).toContain("已压缩对话");
    expect(lastFrame()!).toContain("节省 75%");
  });

  it("/compact 抛错 → 显示出错 notice,不静默吞掉", async () => {
    const { lastFrame, stdin } = render(
      <App {...makeDeps({
        runCommand: (l) => l.startsWith("/compact") ? { handled: true, compact: true } : { handled: true, output: "?" },
        compact: async () => { throw new Error("压缩失败:摘要模型不可用"); },
      })} />,
    );
    for (const ch of "/compact") stdin.write(ch);
    await delay();
    stdin.write("\r");
    for (let i = 0; i < 50 && !lastFrame()!.includes("压缩失败"); i++) await delay(20);
    expect(lastFrame()!).toContain("压缩失败");
  });
});

describe('App shared scheduler', () => {
  it.each([
    ["zh", "运行中可按回车追加消息", "已追加，将随下一次模型请求发送。"],
    ["en", "Press Enter to add a message", "Added to the next model request."],
  ] as const)("运行中追加的图文在本回合的下一次请求被读取，界面只回显预览 (%s)", async (lang, hint, notice) => {
    setLang(lang);
    const { BackgroundRuntime } = await import("../../agent/background_runtime.js");
    const { SessionScheduler } = await import("../../agent/session_scheduler.js");
    const { Session } = await import("../../session/session.js");
    const { deferred } = await import("../../agent/background_test_helpers.js");
    const nextStep = deferred<void>();
    const session = new Session("", "m");
    const run = vi.fn(async (_signal: AbortSignal, boundary: () => Promise<boolean>) => {
      await nextStep.promise;
      await boundary();
      return { kind: "completed" as const };
    });
    const scheduler = new SessionScheduler({
      runtime: new BackgroundRuntime(), session, save: () => {}, run,
      user: async text => { session.addUser(text); },
    });
    const dir = mkdtempSync(path.join(os.tmpdir(), "dao-steering-"));
    const file = path.join(dir, "shot.png");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    writeFileSync(file, png);
    const paste = "review this\na\nb\nc\nd\ne\nlast line only for the model";
    const ui = render(<App {...makeDeps({ scheduler })} />);
    try {
      scheduler.submit("start");
      await vi.waitFor(() => expect(ui.lastFrame()).toContain(hint));
      ui.stdin.write(`\x1b[200~${paste}\x1b[201~`);
      ui.stdin.write(`\x1b[200~${file}\x1b[201~`);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain("[图片#2]"));
      ui.stdin.write("\r");
      await vi.waitFor(() => expect(ui.lastFrame()).toContain(notice));
      const frame = ui.lastFrame()!;
      expect(frame.match(/review this/g)).toHaveLength(1);
      expect(frame).not.toContain("last line only for the model");
      expect(frame).not.toContain("base64");
      expect(frame).toContain("[图片#2]");
      expect(session.messages.at(-1)?.content).toBe("start");

      nextStep.resolve();
      await scheduler.finished();
      expect(run).toHaveBeenCalledTimes(1);
      expect(session.messages.at(-1)?.content).toEqual([
        { type: "text", text: paste },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
      ]);
    } finally {
      nextStep.resolve();
      ui.unmount();
      scheduler.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('后台等待不点亮圆点,正常完成用绿点,后续失败用黄点', async () => {
    const { BackgroundRuntime } = await import('../../agent/background_runtime.js');
    const { SessionScheduler } = await import('../../agent/session_scheduler.js');
    const { Session } = await import('../../session/session.js');
    const { execution } = await import('../../agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const task = execution(runtime);
    const tabAttention = { mark: vi.fn(), clear: vi.fn() };
    let runs = 0;
    const scheduler = new SessionScheduler({ runtime, session: new Session('', 'm'), save: () => {}, user: async () => {},
      run: async () => ++runs === 1 ? { kind: 'completed' }
        : runs === 3 ? { kind: 'failed', error: new Error('后续请求失败') } : { kind: 'completed' } });
    const ui = render(<App {...makeDeps({ scheduler, tabAttention })} />);
    try {
      await delay(); scheduler.submit('start'); await scheduler.settled();
      expect(scheduler.status().state).toBe('waiting');
      expect(tabAttention.mark).not.toHaveBeenCalled();
      task.finish(); await scheduler.finished();
      expect(tabAttention.mark).toHaveBeenCalledTimes(1);
      expect(tabAttention.mark).toHaveBeenLastCalledWith("completed");
      tabAttention.clear.mockClear();
      scheduler.submit('next'); await scheduler.settled();
      expect(tabAttention.clear).toHaveBeenCalledTimes(1);
      expect(tabAttention.mark).toHaveBeenCalledTimes(2);
      expect(tabAttention.mark).toHaveBeenLastCalledWith();
      scheduler.pause();
      expect(tabAttention.mark).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); scheduler.close(); }
  });
  it.each(['/cost', '/tasks', '/status', '/theme', '/mode', '/no-such-command'])('%s preserves background waiting and automatic completion', async (command) => {
    setLang('zh');
    const { BackgroundRuntime } = await import('../../agent/background_runtime.js');
    const { SessionScheduler } = await import('../../agent/session_scheduler.js');
    const { Session } = await import('../../session/session.js');
    const { execution } = await import('../../agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const task = execution(runtime); const session = new Session('', 'm'); let runs = 0;
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user: async () => {},
      run: async () => { runs++; return { kind: 'completed' }; } });
    const runCommand = vi.fn(() => ({ handled: true, output: 'status result' }));
    const ui = render(<App {...makeDeps({ scheduler, runCommand })} />);
    try {
      scheduler.submit('start'); await scheduler.settled(); await delay();
      ui.stdin.write(command); await delay(); ui.stdin.write('\r'); await delay();
      expect(scheduler.status().state).toBe('waiting'); expect(runtime.activeWaits).toBe(0); expect(runtime.waiting).toBe(true);
      if (command !== '/theme') expect(runCommand).toHaveBeenCalledWith(command);
      task.finish(); await scheduler.finished(); expect(runs).toBe(2); expect(runtime.events()).toEqual([]);
    } finally { ui.unmount(); scheduler.close(); }
  });

  it('真实调度器:运行中回车追加后按 Esc 只取消排队输入,当前回合继续', async () => {
    setLang('zh');
    const { BackgroundRuntime } = await import('../../agent/background_runtime.js');
    const { SessionScheduler } = await import('../../agent/session_scheduler.js');
    const { Session } = await import('../../session/session.js');
    const { deferred } = await import('../../agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const session = new Session('', 'm'); const gate = deferred<void>(); let runs = 0;
    const user = vi.fn(async (text: string | unknown) => { session.addUser(text as string); });
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user,
      run: async (_signal, boundary) => { runs++; await gate.promise; await boundary(); return { kind: 'completed' }; } });
    const ui = render(<App {...makeDeps({ scheduler })} />);
    try {
      await delay(); scheduler.submit('start'); await delay();
      expect(scheduler.status().state).toBe('running');
      ui.stdin.write('补充要求'); await delay(); ui.stdin.write('\r'); await delay();
      expect(scheduler.queuedCount()).toBe(1);
      ui.stdin.write('\x1b'); await delay();
      expect(scheduler.queuedCount()).toBe(0);
      expect(scheduler.status().state).toBe('running');
      expect(ui.lastFrame()).toContain('已取消排队中的补充输入');
      gate.resolve(); await scheduler.finished();
      expect(runs).toBe(1); expect(user.mock.calls.map((c) => c[0])).toEqual(['start']);
      expect(scheduler.status().state).toBe('idle');
    } finally { gate.resolve(); ui.unmount(); scheduler.close(); }
  });

  it('真实调度器:运行中输入斜杠命令——只读命令立即执行,pauses 命令等回合结束再执行,都不进模型', async () => {
    setLang('zh');
    const { BackgroundRuntime } = await import('../../agent/background_runtime.js');
    const { SessionScheduler } = await import('../../agent/session_scheduler.js');
    const { Session } = await import('../../session/session.js');
    const { deferred } = await import('../../agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const session = new Session('', 'm'); const gate = deferred<void>();
    const user = vi.fn(async (text: string | unknown) => { session.addUser(text as string); });
    const runCommand = vi.fn(async () => ({ handled: true, output: 'ok' }));
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user,
      run: async (_signal, boundary) => { await gate.promise; await boundary(); return { kind: 'completed' }; } });
    const ui = render(<App {...makeDeps({ scheduler, runCommand })} />);
    try {
      await delay(); scheduler.submit('start'); await delay();
      ui.stdin.write('/cost'); await delay(); ui.stdin.write('\r'); await delay();
      expect(runCommand).toHaveBeenCalledWith('/cost');
      ui.stdin.write('/clear'); await delay(); ui.stdin.write('\r'); await delay();
      expect(runCommand).not.toHaveBeenCalledWith('/clear');
      expect(scheduler.status().state).toBe('running'); // 没打断当前回合
      expect(ui.lastFrame()).toContain('当前回合结束后执行:/clear');
      expect(scheduler.queuedCount()).toBe(0);
      gate.resolve(); await scheduler.finished(); await delay(); await delay();
      expect(runCommand).toHaveBeenCalledWith('/clear');
      expect(user.mock.calls.map((c) => c[0])).toEqual(['start']); // 命令没被当文本发给模型
    } finally { gate.resolve(); ui.unmount(); scheduler.close(); }
  });

  it('运行中排队的命令可被 Esc 取消,且不打断当前回合', async () => {
    setLang('zh');
    let sawAbort = false;
    const runCommand = vi.fn(async () => ({ handled: true }));
    const ui = render(<App {...makeDeps({
      runCommand,
      submit: async (_t, { signal }) => new Promise<void>((_r, reject) => {
        signal.addEventListener('abort', () => { sawAbort = true; reject(new Error('aborted')); });
      }),
    })} />);
    ui.stdin.write('go'); await delay(); ui.stdin.write('\r'); await delay();
    ui.stdin.write('/model'); await delay(); ui.stdin.write('\r'); await delay();
    ui.stdin.write('\x1b'); await delay();
    expect(sawAbort).toBe(false);
    expect(ui.lastFrame()).toContain('已取消排队中的补充输入');
    ui.stdin.write('\x1b'); await delay(); await delay();
    expect(sawAbort).toBe(true);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('renders waiting, Esc pauses automatic wakeup, new user input resumes', async () => {
    setLang('zh');
    const { BackgroundRuntime } = await import('../../agent/background_runtime.js');
    const { SessionScheduler } = await import('../../agent/session_scheduler.js');
    const { Session } = await import('../../session/session.js');
    const { execution } = await import('../../agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const a = execution(runtime); const session = new Session('', 'm'); let runs = 0;
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user: async (text) => { session.addUser(text); },
      run: async () => { runs++; return { kind: 'completed' }; } });
    const ui = render(<App {...makeDeps({ scheduler })} />);
    try {
      scheduler.submit('start'); await scheduler.settled(); await delay();
      expect(ui.lastFrame()).toContain('等待 1 个后台任务');
      ui.stdin.write('\x1b'); await delay();
      expect(scheduler.status().state).toBe('paused');
      expect(ui.lastFrame()).not.toContain('会话已暂停');
      expect(ui.lastFrame()).toContain('后台任务仍在运行');
      a.finish(); await delay(); expect(runs).toBe(1);
      expect(ui.lastFrame()).not.toContain('会话已暂停');
      expect(ui.lastFrame()).not.toContain('后台任务仍在运行');
      ui.stdin.write('continue'); await delay(); ui.stdin.write('\r'); await delay();
      expect(runs).toBe(2); expect(runtime.events()).toEqual([]);
    } finally { ui.unmount(); scheduler.close(); }
  });
});
