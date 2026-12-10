import { describe, it, expect } from "vitest";
import { parseCliArgs, UnknownFlagError } from "./args.js";

describe("parseCliArgs", () => {
  it("--mcp-config 可重复、--append-system-prompt-file 取最后一个,值都不进 prompt", () => {
    const o = parseCliArgs(["--mcp-config", "/a/mcp.json", "--append-system-prompt-file", "/a/hint.md", "--mcp-config", "b.json", "修 bug"]);
    expect(o.mcpConfigFiles).toEqual(["/a/mcp.json", "b.json"]);
    expect(o.appendSystemPromptFile).toBe("/a/hint.md");
    expect(o.prompt).toBe("修 bug");
  });

  it("不给 --mcp-config 时为空数组", () => {
    const o = parseCliArgs(["hi"]);
    expect(o.mcpConfigFiles).toEqual([]);
    expect(o.appendSystemPromptFile).toBeUndefined();
  });

  it("--eval 展开为五个隔离开关,但不关内置技能与 hooks", () => {
    const o = parseCliArgs(["--eval", "做点事"]);
    expect(o).toMatchObject({ noMemory: true, noSkills: true, noMcp: true, noProjectInstructions: true, noWeb: true });
    expect(o.noBuiltinSkills).toBe(false);
    expect(o.noHooks).toBe(false);
    expect(o.prompt).toBe("做点事");
  });

  it("--no-skills 同时关内置技能", () => {
    const o = parseCliArgs(["--no-skills"]);
    expect(o.noSkills).toBe(true);
    expect(o.noBuiltinSkills).toBe(true);
  });

  it("-c <id> 的 id 不进 prompt", () => {
    const o = parseCliArgs(["-c", "20260717-143212-b8wt"]);
    expect(o.continue).toBe(true);
    expect(o.resumeId).toBe("20260717-143212-b8wt");
    expect(o.prompt).toBe("");
  });

  it("-c 后跟 flag 时不当 id", () => {
    const o = parseCliArgs(["--continue", "--yolo"]);
    expect(o.continue).toBe(true);
    expect(o.resumeId).toBeUndefined();
    expect(o.yolo).toBe(true);
  });

  it("--api-key k --provider deepseek hi 的 prompt 为 hi", () => {
    const o = parseCliArgs(["--api-key", "k", "--provider", "deepseek", "hi"]);
    expect(o.prompt).toBe("hi");
    expect(o.apiKey).toBe("k");
    expect(o.provider).toBe("deepseek");
  });

  it("--api-key 缺有效 --provider 时报错", () => {
    expect(() => parseCliArgs(["--api-key", "k", "hi"])).toThrow(/--provider/);
    expect(() => parseCliArgs(["--api-key", "k", "--provider", "nope"])).toThrow(/--provider/);
  });

  it("--model 值不进 prompt;权限参数进 perms", () => {
    const o = parseCliArgs(["--model", "m1", "--allow", "Bash(npm test)", "--add-dir", "/x", "--permission-mode", "yolo", "改个 bug"]);
    expect(o.model).toBe("m1");
    expect(o.perms.allow).toEqual(["Bash(npm test)"]);
    expect(o.perms.additionalDirectories).toEqual(["/x"]);
    expect(o.perms.defaultMode).toBe("bypassPermissions");
    expect(o.prompt).toBe("改个 bug");
  });

  it("--goal 及旧别名进长任务;--debug 等同 --verbose", () => {
    for (const f of ["--goal", "--task", "--coordinator"]) expect(parseCliArgs([f]).longTask).toBe(true);
    expect(parseCliArgs(["--debug"]).verbose).toBe(true);
    expect(parseCliArgs([]).longTask).toBe(false);
  });

  it("拼错的 --hlep 抛 UnknownFlagError", () => {
    expect(() => parseCliArgs(["--hlep"])).toThrow(UnknownFlagError);
    try { parseCliArgs(["--hlep", "x"]); } catch (e) { expect((e as UnknownFlagError).flag).toBe("--hlep"); }
  });
});
