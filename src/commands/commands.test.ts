import { describe, it, expect, vi, afterEach } from "vitest";
import { dispatchCommand } from "./commands.js";
import { Session } from "../session/session.js";
import { setLang, getLang, switchLang } from "../i18n/i18n.js";

// 命令测试只验证切换行为;持久化由 i18n 测试覆盖,禁止写入开发者的真实配置。
vi.mock("../i18n/i18n.js", async (original) => {
  const actual = await original<typeof import("../i18n/i18n.js")>();
  return { ...actual, switchLang: vi.fn(async (lang: Parameters<typeof actual.setLang>[0]) => actual.setLang(lang)) };
});
afterEach(() => {
  setLang("zh");
  vi.clearAllMocks();
});

function sess() {
  return new Session("SYS", "deepseek-v4-pro");
}

describe("dispatchCommand", () => {
  it("treats non-slash input as not a command", () => {
    expect(dispatchCommand("hello", sess()).handled).toBe(false);
  });

  it("/clear resets the conversation", () => {
    const s = sess();
    s.addUser("a");
    s.lastPromptTokens = 50000;
    s.lastSentLength = 10;
    s.addUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 50 }, "deepseek-v4-pro");
    dispatchCommand("/clear", s);
    expect(s.messages).toHaveLength(1);
    expect(s.lastPromptTokens).toBeUndefined();
    expect(s.lastSentLength).toBe(0);
    // usage 也应归零(Input/Output/Cache hit 都重置)
    expect(s.usage.promptTokens).toBe(0);
    expect(s.usage.completionTokens).toBe(0);
    expect(s.usage.cacheHitTokens).toBe(0);
    expect(s.cacheHitRatio()).toBe(0);
  });

  it("/exit signals exit", () => {
    expect(dispatchCommand("/exit", sess()).exit).toBe(true);
  });

  it("/compact signals compaction", () => {
    const r = dispatchCommand("/compact", sess());
    expect(r.handled).toBe(true);
    expect(r.compact).toBe(true);
  });

  it("/lang 带参切换语言并生效", async () => {
    setLang("en");
    const r = dispatchCommand("/lang zh", sess());
    expect(r.handled).toBe(true);
    expect(r.output).toContain("中文");
    expect(switchLang).toHaveBeenCalledWith("zh");
    await vi.waitFor(() => expect(getLang()).toBe("zh")); // switchLang 异步持久化,语言先行生效
    const r2 = dispatchCommand("/lang en", sess());
    expect(r2.output).toContain("English");
    expect(switchLang).toHaveBeenLastCalledWith("en");
    await vi.waitFor(() => expect(getLang()).toBe("en"));
  });

  it("/lang 无参在 zh/en 间切换", async () => {
    setLang("zh");
    dispatchCommand("/lang", sess());
    await vi.waitFor(() => expect(getLang()).toBe("en"));
    dispatchCommand("/lang", sess());
    await vi.waitFor(() => expect(getLang()).toBe("zh"));
  });

  it("/lang 非法参数报错且不改动语言", () => {
    setLang("zh");
    const r = dispatchCommand("/lang fr", sess());
    expect(r.handled).toBe(true);
    expect(r.output).toContain("zh / en");
    expect(getLang()).toBe("zh");
    expect(switchLang).not.toHaveBeenCalled();
  });

  it("unknown command is handled with a hint", () => {
    const r = dispatchCommand("/wat", sess());
    expect(r.handled).toBe(true);
    expect(r.output).toContain("未知命令");
  });

  it("绝对路径（含 /）不当命令处理", () => {
    expect(dispatchCommand("/Users/x/Desktop/a.png", sess()).handled).toBe(false);
    expect(dispatchCommand("/usr/bin/node", sess()).handled).toBe(false);
    expect(dispatchCommand("/var/log/syslog", sess()).handled).toBe(false);
  });

  it("含 . 的路径不当命令处理", () => {
    expect(dispatchCommand("/Desktop/a.jpeg", sess()).handled).toBe(false);
  });

  it("合法命令名（含冒号/下划线/连字符）仍正常分发", () => {
    // 冒号、下划线、连字符是合法命令名字符
    const r = dispatchCommand("/wat", sess());
    expect(r.handled).toBe(true);
  });

  it("/help 里 /batch 不再提 worktree", () => {
    const out = dispatchCommand("/help", sess()).output ?? "";
    expect(out).toContain("/batch");
    expect(out).not.toContain("worktree");
  });
});
