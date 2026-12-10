import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionGate } from "./gate.js";
import type { ApprovalDecision, ApprovalRequest } from "../approval/types.js";
import type { Tool } from "../tools/types.js";
import type { PermissionMode } from "./settings.js";

const tool = (over: Partial<Tool> = {}) => ({ capability: "write", ...over }) as Tool;
let root: string;
let outside: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".dao-gate-ws-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".dao-gate-out-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function mk(answer: ApprovalDecision, mode: PermissionMode = "default") {
  const seen: ApprovalRequest[][] = [];
  const persisted = { rules: [] as string[], dirs: [] as string[] };
  const gate = new PermissionGate({
    getMode: () => mode,
    getRules: () => ({ allow: [], additionalDirectories: [] }),
    prompt: async (reqs) => { seen.push(reqs); return new Map(reqs.map((r) => [r.id, answer])); },
    getWorkspaceRoot: () => root,
    persistRule: (r) => { persisted.rules.push(r); },
    persistDir: (d) => { persisted.dirs.push(d); },
  });
  return { gate, seen, persisted };
}
const req = (toolName: string, args: object, id = "1"): ApprovalRequest =>
  ({ id, toolName, capability: "write", summary: toolName, argsJson: JSON.stringify(args) });

describe("PermissionGate", () => {
  it("越界写入点'始终允许' → 持久化目录,之后同目录其它文件不再问", async () => {
    const { gate, persisted } = mk("always");
    const a = JSON.stringify({ file_path: path.join(outside, "a.txt") });
    expect(gate.decide("Write", a, tool())).toBe("ask");
    expect(await gate.requestBatch([req("Write", { file_path: path.join(outside, "a.txt") })])).toEqual(new Map([["1", true]]));
    expect(persisted.dirs).toEqual([outside]);
    expect(gate.decide("Write", JSON.stringify({ file_path: path.join(outside, "b.txt") }), tool())).toBe("allow");
  });

  it("'本会话' 只在内存生效,不持久化;子代理 gate 共享", async () => {
    const { gate, persisted } = mk("session");
    await gate.requestBatch([req("mcp__gh__x", {})]);
    expect(persisted.rules).toEqual([]);
    expect(gate.decide("mcp__gh__x", "{}", tool({ capability: "network" }))).toBe("allow");
    expect(gate.withOverride("default").decide("mcp__gh__x", "{}", tool())).toBe("allow");
  });

  it("硬黑名单:标 dangerous/noPersist,即便回答 always 也不记", async () => {
    const { gate, seen, persisted } = mk("always");
    const r = req("Bash", { command: "rm -rf ~" });
    await gate.requestBatch([r]);
    expect(seen[0]![0]).toMatchObject({ dangerous: true, sensitive: true, noPersist: true });
    expect(persisted.rules).toEqual([]);
    expect(gate.decide("Bash", r.argsJson!, tool({ capability: "exec" }))).toBe("ask");
  });

  it("拒绝 → false", async () => {
    const { gate } = mk("deny");
    expect(await gate.requestBatch([req("Bash", { command: "rm -rf /" })])).toEqual(new Map([["1", false]]));
  });

  it("工具自检:deny 直接拒;ask 在 default 升级、yolo 放行", () => {
    const strict = tool({ checkPermissions: () => "ask" });
    expect(mk("deny").gate.decide("Bash", '{"command":"ls"}', strict)).toBe("ask");
    expect(mk("deny", "bypassPermissions").gate.decide("Bash", '{"command":"ls"}', strict)).toBe("allow");
    expect(mk("deny").gate.decide("Bash", '{"command":"ls"}', tool({ checkPermissions: () => "deny" }))).toBe("deny");
  });

  it("withOverride 换工作区根(worktree 子代理)", () => {
    const { gate } = mk("deny");
    const a = JSON.stringify({ file_path: path.join(outside, "x.ts") });
    expect(gate.decide("Edit", a, tool())).toBe("ask");
    expect(gate.withOverride("default", outside).decide("Edit", a, tool())).toBe("allow");
  });

  it("yolo:越界/凭据放行,硬黑名单仍问", () => {
    const { gate } = mk("deny", "bypassPermissions");
    expect(gate.decide("Write", JSON.stringify({ file_path: "/usr/local/x" }), tool())).toBe("allow");
    expect(gate.decide("Bash", JSON.stringify({ command: "mkfs.ext4 /dev/sda" }), tool())).toBe("ask");
  });
});
