import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide, rememberKey, matchesIfClause, type DecideParams } from "./engine.js";

let root: string;
let other: string;
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".dao-engine-test-ws-")));
  other = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".dao-engine-test-other-")));
  fs.mkdirSync(path.join(other, "repo", ".git"), { recursive: true });
  fs.mkdirSync(path.join(other, "repo", "src"), { recursive: true });
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

const p = (toolName: string, args: object, extra: Partial<DecideParams> = {}): DecideParams => ({
  toolName, argsJson: JSON.stringify(args), mode: "default", allow: [], dirs: [root], workspaceRoot: root, ...extra,
});
const d = (toolName: string, args: object, extra: Partial<DecideParams> = {}) => decide(p(toolName, args, extra));
const home = os.homedir();

describe("decide · Bash", () => {
  it("普通/复杂命令直接放行(不再静态猜命令)", () => {
    for (const command of [
      "cd src && npm test", "npx tsc --noEmit", "python3 - <<'EOF'\nprint('use sudo')\nEOF",
      "rm -rf build", "ls $(pwd)", "git reset --hard HEAD~1",
    ]) expect(d("Bash", { command }).decision).toBe("allow");
  });
  it("硬黑名单 → ask(hardline),yolo 下也问", () => {
    expect(d("Bash", { command: "rm -rf ~" })).toMatchObject({ decision: "ask", kind: "hardline" });
    expect(d("Bash", { command: "git push --force origin main" }, { mode: "bypassPermissions" }))
      .toMatchObject({ decision: "ask", kind: "hardline" });
  });
  it("硬黑名单不能被 allow 规则放行", () => {
    expect(d("Bash", { command: "rm -rf /" }, { allow: ["Bash"] }).decision).toBe("ask");
  });
});

describe("decide · 文件工具", () => {
  it("工作区内读写放行(含相对路径)", () => {
    expect(d("Edit", { file_path: "src/a.ts" }).decision).toBe("allow");
    expect(d("Write", { file_path: path.join(root, "new/dir/b.ts") }).decision).toBe("allow");
  });
  it("工作区外写入 → ask(outside);读放行", () => {
    expect(d("Write", { file_path: "/usr/local/bin/evil.sh" })).toMatchObject({ decision: "ask", kind: "outside" });
    expect(d("Edit", { file_path: "~/.zshrc" })).toMatchObject({ decision: "ask", kind: "outside" });
    expect(d("Read", { file_path: "/usr/include/stdio.h" }).decision).toBe("allow");
  });
  it("临时目录、附加目录在边界内", () => {
    expect(d("Write", { file_path: path.join(os.tmpdir(), "x.txt") }).decision).toBe("allow");
    expect(d("Write", { file_path: "/tmp/x.txt" }).decision).toBe("allow");
    expect(d("Write", { file_path: path.join(other, "a.txt") }, { dirs: [root, other] }).decision).toBe("allow");
  });
  it("../ 跳出工作区算越界", () => {
    expect(d("Write", { file_path: "../outside.txt" }).kind).toBe("outside");
  });
  it("符号链接指向区外算越界", () => {
    const link = path.join(root, "link-out");
    fs.symlinkSync(other, link);
    expect(d("Write", { file_path: path.join(link, "x.txt") }).kind).toBe("outside");
  });
  it("凭据路径 → ask(credential),读写都问,工作区内的 .env 也问", () => {
    expect(d("Read", { file_path: "~/.ssh/id_rsa" })).toMatchObject({ decision: "ask", kind: "credential" });
    expect(d("Read", { file_path: path.join(home, ".aws/credentials") }).kind).toBe("credential");
    expect(d("Read", { file_path: ".env" }).kind).toBe("credential");
    expect(d("Read", { file_path: ".env.local" }).kind).toBe("credential");
    expect(d("Grep", { path: "certs/server.pem", pattern: "x" }).kind).toBe("credential");
    expect(d("Read", { file_path: ".env.example" }).decision).toBe("allow");
    expect(d("Read", { file_path: "~/.ssh/id_rsa.pub" }).decision).toBe("allow");
  });
  it("yolo 下文件工具全部放行", () => {
    expect(d("Write", { file_path: "/usr/local/bin/x" }, { mode: "bypassPermissions" }).decision).toBe("allow");
    expect(d("Read", { file_path: "~/.ssh/id_rsa" }, { mode: "bypassPermissions" }).decision).toBe("allow");
  });
});

describe("decide · 其它工具", () => {
  it("MCP 工具 → ask(mcp),allow 规则后放行", () => {
    expect(d("mcp__gh__create_issue", {})).toMatchObject({ decision: "ask", kind: "mcp" });
    expect(d("mcp__gh__create_issue", {}, { allow: ["mcp__gh__create_issue"] }).decision).toBe("allow");
  });
  it("内置非文件工具放行", () => {
    for (const t of ["WebFetch", "WebSearch", "TodoWrite", "Agent", "LSP"]) expect(d(t, {}).decision).toBe("allow");
  });
});

describe("rememberKey(始终允许记什么)", () => {
  it("越界写入记目录:有 git 仓库记仓库根,否则记所在目录", () => {
    const v1 = d("Write", { file_path: path.join(other, "repo/src/a.ts") });
    expect(rememberKey(v1, "Write", JSON.stringify({ file_path: path.join(other, "repo/src/a.ts") }), root)).toEqual({ dir: path.join(other, "repo") });
    const v2 = d("Write", { file_path: path.join(other, "plain.txt") });
    expect(rememberKey(v2, "Write", JSON.stringify({ file_path: path.join(other, "plain.txt") }), root)).toEqual({ dir: other });
  });
  it("记住目录后,该目录下其它文件不再问", () => {
    const dir = path.join(other, "repo");
    expect(d("Edit", { file_path: path.join(dir, "src/other.ts") }, { dirs: [root, dir] }).decision).toBe("allow");
  });
  it("凭据记精确文件,记住后放行", () => {
    const v = d("Read", { file_path: ".env" });
    const k = rememberKey(v, "Read", JSON.stringify({ file_path: ".env" }), root);
    expect(k).toEqual({ rule: `Read(${path.join(root, ".env")})` });
    expect(d("Read", { file_path: ".env" }, { allow: [(k as { rule: string }).rule] }).decision).toBe("allow");
  });
  it("MCP 记工具名;硬黑名单不可记", () => {
    expect(rememberKey(d("mcp__a__b", {}), "mcp__a__b", "{}", root)).toEqual({ rule: "mcp__a__b" });
    expect(rememberKey(d("Bash", { command: "rm -rf /" }), "Bash", JSON.stringify({ command: "rm -rf /" }), root)).toBeNull();
  });
});

describe("matchesIfClause(hooks 的 if 条件)", () => {
  it("前缀/通配", () => {
    expect(matchesIfClause("Bash(git push:*)", "Bash", JSON.stringify({ command: "git push origin main" }))).toBe(true);
    expect(matchesIfClause("Bash(git push *)", "Bash", JSON.stringify({ command: "git push origin" }))).toBe(true);
    expect(matchesIfClause("Bash(git push:*)", "Bash", JSON.stringify({ command: "git status" }))).toBe(false);
    expect(matchesIfClause("Edit(*.ts)", "Edit", JSON.stringify({ file_path: "src/a.ts" }))).toBe(true);
  });
});
