import { describe, it, expect } from "vitest";
import { helpText, isHelpRequest, findUnknownFlag } from "./help.js";

describe("isHelpRequest", () => {
  it("--help / -h / 单独的 help 子命令都算", () => {
    expect(isHelpRequest(["--help"])).toBe(true);
    expect(isHelpRequest(["-h"])).toBe(true);
    expect(isHelpRequest(["--yolo", "--help"])).toBe(true);
    expect(isHelpRequest(["help"])).toBe(true);
  });
  it("提示词里出现 help 字样不算", () => {
    expect(isHelpRequest(["help", "me", "fix", "this"])).toBe(false);
    expect(isHelpRequest(["解释 -h 参数"])).toBe(false);
    expect(isHelpRequest([])).toBe(false);
  });
});

describe("findUnknownFlag", () => {
  it("已知参数(含带值参数)都放行", () => {
    expect(findUnknownFlag(["--yolo", "--goal", "做点事"])).toBeUndefined();
    expect(findUnknownFlag(["--api-key", "--weird-key", "--provider", "deepseek", "hi"])).toBeUndefined();
    expect(findUnknownFlag(["--allow", "Bash(npm test)", "--add-dir", "/x", "--permission-mode", "yolo"])).toBeUndefined();
    expect(findUnknownFlag(["-c", "20260717-143212-b8wt"])).toBeUndefined();
    expect(findUnknownFlag(["--eval", "--no-web", "--verbose", "--model", "m", "task"])).toBeUndefined();
    expect(findUnknownFlag(["--mcp-config", "/a/mcp.json", "--append-system-prompt-file", "/a/hint.md", "task"])).toBeUndefined();
  });
  it("未知的 --xxx 报出来,避免被当成提示词发给模型", () => {
    expect(findUnknownFlag(["--hlep"])).toBe("--hlep");
    expect(findUnknownFlag(["--yolo", "--dry-run", "task"])).toBe("--dry-run");
    expect(findUnknownFlag(["--obs", "x"])).toBe("--obs"); // 观测旁路已删除
  });
  it("单横线 token 和多词提示词里的普通文本不误伤", () => {
    expect(findUnknownFlag(["解释", "ls", "-la", "的含义"])).toBeUndefined();
    expect(findUnknownFlag(["把 --foo 参数删掉"])).toBeUndefined();
  });
});

describe("helpText", () => {
  it("中英文都列出主要参数和子命令", () => {
    for (const lang of ["zh", "en"] as const) {
      const h = helpText(lang, "1.2.3");
      for (const s of ["--yolo", "--goal", "--continue", "--eval", "--help", "--version", "trust", "schedule", "plugin", "skill add"]) {
        expect(h).toContain(s);
      }
      expect(h).toContain("1.2.3");
    }
  });
});
