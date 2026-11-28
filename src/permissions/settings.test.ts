import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseSettings, parseMode, extractCliPermissions, mergePermissions,
  appendPermissionSync, removePermissionSync, loadPermissions, emptyPermissions,
} from "./settings.js";

describe("parseSettings", () => {
  it("只取 allow / additionalDirectories / defaultMode", () => {
    const c = parseSettings(JSON.stringify({ permissions: { allow: ["mcp__a"], additionalDirectories: ["../x"], defaultMode: "bypassPermissions" } }));
    expect(c).toEqual({ allow: ["mcp__a"], additionalDirectories: ["../x"], defaultMode: "bypassPermissions", legacy: [] });
  });
  it("旧字段(deny/ask/autoMode/bashClassifier)只上报为 legacy,不生效;空数组不算", () => {
    const c = parseSettings(JSON.stringify({ permissions: { deny: ["Read(.env)"], ask: [], autoMode: { deny: ["x"] } } }));
    expect(c.legacy).toEqual(["deny", "autoMode"]);
    expect(c).not.toHaveProperty("deny");
  });
  it("损坏的 JSON → 空配置", () => {
    expect(parseSettings("{oops")).toEqual({ ...emptyPermissions(), legacy: [] });
  });
});

describe("parseMode", () => {
  it("旧模式值归到 default;yolo 别名", () => {
    expect(parseMode("auto")).toBe("default");
    expect(parseMode("plan")).toBe("default");
    expect(parseMode("yolo")).toBe("bypassPermissions");
    expect(parseMode("nope")).toBeUndefined();
  });
});

describe("extractCliPermissions", () => {
  it("抽出 --allow/--add-dir/--permission-mode,其余保留", () => {
    const { config, rest } = extractCliPermissions(["--allow", "mcp__a", "--add-dir", "/x", "--permission-mode", "bypassPermissions", "hello"]);
    expect(config).toEqual({ allow: ["mcp__a"], additionalDirectories: ["/x"], defaultMode: "bypassPermissions" });
    expect(rest).toEqual(["hello"]);
  });
});

describe("mergePermissions", () => {
  it("列表并集去重,defaultMode 取最高层", () => {
    const out = mergePermissions([
      { allow: ["a"], additionalDirectories: ["/d"], defaultMode: "bypassPermissions" },
      { allow: ["a", "b"], additionalDirectories: [], defaultMode: "default" },
    ]);
    expect(out).toEqual({ allow: ["a", "b"], additionalDirectories: ["/d"], defaultMode: "default" });
  });
});

describe("读写 settings 文件", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "dao-settings-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("append 去重且保留其它字段;remove 返回是否删到", () => {
    const f = path.join(dir, "sub", "settings.local.json");
    appendPermissionSync(f, "allow", "mcp__a");
    appendPermissionSync(f, "allow", "mcp__a");
    appendPermissionSync(f, "additionalDirectories", "/x");
    const obj = JSON.parse(fs.readFileSync(f, "utf8"));
    obj.theme = "dark";
    fs.writeFileSync(f, JSON.stringify(obj));
    expect(removePermissionSync(f, "allow", "mcp__a")).toBe(true);
    expect(removePermissionSync(f, "allow", "mcp__a")).toBe(false);
    expect(JSON.parse(fs.readFileSync(f, "utf8"))).toEqual({ theme: "dark", permissions: { allow: [], additionalDirectories: ["/x"] } });
  });

  it("loadPermissions 合并多层、记来源、收集 legacy", async () => {
    const a = path.join(dir, "a.json");
    const b = path.join(dir, "b.json");
    fs.writeFileSync(a, JSON.stringify({ permissions: { allow: ["x"], deny: ["Bash(rm:*)"] } }));
    fs.writeFileSync(b, JSON.stringify({ permissions: { additionalDirectories: ["/d"] } }));
    const r = await loadPermissions([a, path.join(dir, "missing.json"), b]);
    expect(r.config).toEqual({ allow: ["x"], additionalDirectories: ["/d"] });
    expect(r.sources.get("allow:x")).toBe(a);
    expect(r.sources.get("additionalDirectories:/d")).toBe(b);
    expect(r.legacy).toEqual([{ file: a, keys: ["deny"] }]);
  });
});
