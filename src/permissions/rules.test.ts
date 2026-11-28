import { describe, it, expect } from "vitest";
import os from "node:os";
import { parseRule, ruleMatches } from "./rules.js";
import { toCcIdentity } from "./identity.js";

const m = (rule: string, tool: string, value: string) => ruleMatches(parseRule(rule), { ccTool: tool, value });

describe("parseRule", () => {
  it("裸工具名与带 specifier", () => {
    expect(parseRule("Bash")).toEqual({ tool: "Bash" });
    expect(parseRule("Bash(git push:*)")).toEqual({ tool: "Bash", specifier: "git push:*" });
    expect(parseRule("Read(src/(x)/a.ts)")).toEqual({ tool: "Read", specifier: "src/(x)/a.ts" });
  });
});

describe("ruleMatches", () => {
  it("工具名不同不匹配;裸工具名匹配全部", () => {
    expect(m("Read", "Edit", "a")).toBe(false);
    expect(m("mcp__gh__x", "mcp__gh__x", "")).toBe(true);
  });
  it("Bash 前缀带词边界", () => {
    expect(m("Bash(ls:*)", "Bash", "ls -la")).toBe(true);
    expect(m("Bash(ls:*)", "Bash", "ls")).toBe(true);
    expect(m("Bash(ls:*)", "Bash", "lsof")).toBe(false);
    expect(m("Bash(git push *)", "Bash", "git push origin")).toBe(true);
    expect(m("Bash(npm test)", "Bash", "npm test")).toBe(true);
  });
  it("路径 glob:* 不跨段、** 跨段、无斜杠模式比 basename、~/ 展开", () => {
    expect(m("Edit(src/*.ts)", "Edit", "src/a.ts")).toBe(true);
    expect(m("Edit(src/*.ts)", "Edit", "src/x/a.ts")).toBe(false);
    expect(m("Edit(src/**)", "Edit", "src/x/a.ts")).toBe(true);
    expect(m("Read(*.env)", "Read", "deep/dir/prod.env")).toBe(true);
    expect(m("Read(~/.ssh/**)", "Read", `${os.homedir()}/.ssh/id_rsa`)).toBe(true);
    expect(m("Read(//etc/**)", "Read", "/etc/hosts")).toBe(true);
  });
  it("WebFetch domain 含子域", () => {
    expect(m("WebFetch(domain:github.com)", "WebFetch", "https://api.github.com/x")).toBe(true);
    expect(m("WebFetch(domain:github.com)", "WebFetch", "https://evilgithub.com")).toBe(false);
  });
});

describe("toCcIdentity", () => {
  it("DAO 工具映射到规则名 + 取匹配参数", () => {
    expect(toCcIdentity("Bash", JSON.stringify({ command: "ls" }))).toEqual({ ccTool: "Bash", value: "ls" });
    expect(toCcIdentity("NotebookEdit", JSON.stringify({ path: "a.ipynb" }))).toEqual({ ccTool: "Edit", value: "a.ipynb" });
    expect(toCcIdentity("ListDir", JSON.stringify({ path: "." }))).toEqual({ ccTool: "LS", value: "." });
    expect(toCcIdentity("mcp__s__t", "{}")).toEqual({ ccTool: "mcp__s__t", value: "" });
    expect(toCcIdentity("TodoWrite", "{}")).toBeNull();
    expect(toCcIdentity("Read", "{bad json")).toEqual({ ccTool: "Read", value: "" });
  });
});
