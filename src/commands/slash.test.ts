import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createSlashCommands, type SlashDeps, type SlashState } from "./slash.js";
import { Session } from "../session/session.js";
import { setLang, getLang, switchLang } from "../i18n/i18n.js";
import type { Skill } from "../skills/skills.js";

// 命令测试只验证切换行为;持久化由 i18n 测试覆盖,禁止写入开发者的真实配置。
vi.mock("../i18n/i18n.js", async (original) => {
  const actual = await original<typeof import("../i18n/i18n.js")>();
  return { ...actual, switchLang: vi.fn(async (lang: Parameters<typeof actual.setLang>[0]) => actual.setLang(lang)) };
});
beforeEach(() => setLang("zh"));
afterEach(() => {
  setLang("zh");
  vi.clearAllMocks();
});

function setup(over: Partial<SlashDeps> = {}) {
  const session = new Session("SYS", "deepseek-v4-pro");
  const state = { yolo: false, longTask: false, taskTitle: "旧任务", sessionTitle: undefined } as unknown as SlashState;
  const scheduler = { reset: vi.fn() };
  const persist = vi.fn();
  const deps = {
    session, state, persist, scheduler,
    customCommands: new Map(), skills: [] as Skill[],
    ...over,
  } as unknown as SlashDeps;
  return { session, state, scheduler, persist, slash: createSlashCommands(deps) };
}

describe("createSlashCommands", () => {
  it("非斜杠输入与文件路径不当命令", async () => {
    const { slash } = setup();
    expect((await slash.dispatch("hello")).handled).toBe(false);
    for (const p of ["/Users/x/a.png", "/usr/bin/node", "/Desktop/a.jpeg"]) expect((await slash.dispatch(p)).handled, p).toBe(false);
  });

  it("未知命令给提示", async () => {
    const r = await setup().slash.dispatch("/nosuch");
    expect(r.handled).toBe(true);
    expect(r.output).toContain("未知命令:/nosuch");
  });

  it("/yolo 与 /bypass 是同一命令", async () => {
    const { slash, state } = setup();
    const a = await slash.dispatch("/yolo");
    expect(state.yolo).toBe(true);
    const b = await slash.dispatch("/bypass");
    expect(state.yolo).toBe(false);
    const c = await slash.dispatch("/bypass");
    expect(c.output).toBe(a.output);
    expect(b.output).toContain("免审批已关闭");
  });

  it("别名不单列;/help 由命令表生成,列出每个可见命令", async () => {
    const { slash } = setup();
    const names = slash.list().map((c) => c.name);
    for (const alias of ["yolo", "accounts", "task", "quit"]) expect(names).not.toContain(alias);
    const out = (await slash.dispatch("/help")).output ?? "";
    for (const c of slash.list().filter((x) => !x.hidden)) expect(out).toContain(`/${c.name} `);
    expect(out).toContain("/batch");
    expect(out).not.toContain("worktree");
  });

  it("/theme /loop 由交互界面执行:仍列在 /help 与补全里,命令表本身不产出输出", async () => {
    const { slash } = setup();
    const names = slash.list().map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["theme", "loop"]));
    const out = (await slash.dispatch("/help")).output ?? "";
    expect(out).toContain("/theme ");
    expect(out).toContain("/loop ");
    expect(await slash.dispatch("/theme")).toEqual({ handled: true });
  });

  it("/clear 清空对话并重置调度器、任务摘录与存档", async () => {
    const { slash, session, state, scheduler, persist } = setup();
    session.addUser("a");
    session.lastPromptTokens = 50000;
    session.addUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 50 }, "deepseek-v4-pro");
    const r = await slash.dispatch("/clear");
    expect(r.output).toBe("已清空对话(保留系统设定)");
    expect(session.messages).toHaveLength(1);
    expect(session.lastPromptTokens).toBeUndefined();
    expect(session.usage.promptTokens).toBe(0);
    expect(scheduler.reset).toHaveBeenCalled();
    expect(persist).toHaveBeenCalled();
    expect(state.taskTitle).toBeUndefined();
  });

  it("/exit /quit 退出;/quit --keep-background 保留后台", async () => {
    const { slash, state } = setup();
    expect((await slash.dispatch("/exit")).exit).toBe(true);
    expect((await slash.dispatch("/quit")).output).toBe("再见。");
    expect(state.keepBackgroundOnExit).toBeFalsy();
    const r = await slash.dispatch("/quit --keep-background");
    expect(r.exit).toBe(true);
    expect(state.keepBackgroundOnExit).toBe(true);
  });

  it("/compact 发出压缩信号", async () => {
    const r = await setup().slash.dispatch("/compact");
    expect(r).toEqual({ handled: true, compact: true });
  });

  it("/lang 带参切换,无参在 zh/en 间切换,非法参数不改动", async () => {
    const { slash } = setup();
    setLang("en");
    expect((await slash.dispatch("/lang zh")).output).toContain("中文");
    expect(switchLang).toHaveBeenCalledWith("zh");
    await vi.waitFor(() => expect(getLang()).toBe("zh"));
    await slash.dispatch("/lang");
    await vi.waitFor(() => expect(getLang()).toBe("en"));
    vi.clearAllMocks();
    const bad = await slash.dispatch("/lang fr");
    expect(bad.output).toContain("zh / en");
    expect(switchLang).not.toHaveBeenCalled();
  });

  it("兜底顺序:命令表 → 内置 prompt 命令 → 自定义命令 → 技能 → 未知", async () => {
    const skill = { name: "deploy", slug: "deploy", description: "d", body: "部署正文", dir: "/s", file: "/s/SKILL.md" } as unknown as Skill;
    const { slash } = setup({
      customCommands: new Map([["mine", { name: "mine", body: "自定义:$ARGUMENTS" }], ["clear", { name: "clear", body: "不应命中" }]]) as never,
      skills: [skill],
    });
    expect((await slash.dispatch("/clear")).output).toBe("已清空对话(保留系统设定)");
    expect((await slash.dispatch("/remember")).output).toBe("用法:/remember <要记住的事实>");
    expect((await slash.dispatch("/remember 用 pnpm")).prompt).toBe("记住:用 pnpm");
    expect((await slash.dispatch("/mine x")).prompt).toContain("自定义:x");
    expect((await slash.dispatch("/deploy now")).prompt).toContain("部署正文");
  });
});
