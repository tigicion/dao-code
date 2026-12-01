import { describe, it, expect } from "vitest";
import { commandNeedsPause } from "./scheduling.js";
import { createSlashCommands, type SlashDeps } from "./slash.js";

// 读命令表的 pauses 标记;建表本身不触碰依赖。
const commands = createSlashCommands({} as SlashDeps).list();

describe("commandNeedsPause", () => {
  it("只读查询、开关类与未知命令不打断等待", () => {
    for (const c of ["/mode", "/mode yolo", "/tasks", "/status", "/cost", "/help", "/resume", "/recovery", "/lang en", "/theme", "/effort high", "/memory", "/not-a-command", "/review", "/yolo", "/bypass"])
      expect(commandNeedsPause(c, commands), c).toBe(false);
  });
  it("改历史、换会话、换模型/账户的命令先暂停", () => {
    for (const c of ["/clear", "/compact", "/resume abc", "/rewind 2", "/branch", "/btw 记一下", "/goal 做完", "/task 做完", "/coordinator", "/model", "/model x", "/account", "/accounts", "/recovery decide t failed 证据", "/exit", "/quit", "/quit --keep-background"])
      expect(commandNeedsPause(c, commands), c).toBe(true);
  });
  it("普通文本不是命令", () => { expect(commandNeedsPause("修一下 /tmp 下的文件", commands)).toBe(false); });
});
