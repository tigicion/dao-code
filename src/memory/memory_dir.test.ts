import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findGitRoot, memoryDirFor, loadMemoryIndex, isUnderDir, ensureMemoryDir } from "./memory_dir.js";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memdir-")));
}

describe("memoryDirFor", () => {
  it("git 子目录与根目录结果相同", () => {
    const root = tmp();
    const home = tmp();
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "a", "b"), { recursive: true });
    const expected = path.join(home, ".dao", "projects", repo.replaceAll("/", "-"), "memory");
    expect(memoryDirFor(path.join(repo, "a", "b"), home)).toBe(expected);
    expect(memoryDirFor(repo, home)).toBe(expected);
  });

  it("无 git 时用 workspaceRoot", () => {
    const ws = tmp();
    const home = tmp();
    expect(memoryDirFor(ws, home)).toBe(path.join(home, ".dao", "projects", ws.replaceAll("/", "-"), "memory"));
  });
});

describe("findGitRoot", () => {
  it("识别 .git 文件(worktree)", () => {
    const repo = tmp();
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: /elsewhere\n");
    fs.mkdirSync(path.join(repo, "sub"));
    expect(findGitRoot(path.join(repo, "sub"))).toBe(repo);
  });

  it("找不到返回 null", () => {
    expect(findGitRoot(tmp())).toBeNull();
  });
});

describe("loadMemoryIndex", () => {
  it("文件不存在返回空", () => {
    expect(loadMemoryIndex(path.join(tmp(), "nope"))).toEqual({ text: "", truncated: false });
  });

  it("超过上限截断", () => {
    const dir = tmp();
    const lines = Array.from({ length: 205 }, (_, i) => `- [m${i}](m${i}.md) — h`);
    fs.writeFileSync(path.join(dir, "MEMORY.md"), lines.join("\n") + "\n");
    const r = loadMemoryIndex(dir, 200);
    expect(r.truncated).toBe(true);
    expect(r.text.split("\n").length).toBe(200);
    expect(r.text.split("\n")[199]).toBe("- [m199](m199.md) — h");
  });

  it("未超上限原样返回", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "- [a](a.md) — x\n");
    expect(loadMemoryIndex(dir)).toEqual({ text: "- [a](a.md) — x", truncated: false });
  });
});

describe("isUnderDir", () => {
  it("严格位于目录之下", () => {
    expect(isUnderDir("/m/x.md", "/m")).toBe(true);
    expect(isUnderDir("/m", "/m")).toBe(false);
    expect(isUnderDir("/m/../y", "/m")).toBe(false);
    expect(isUnderDir("/mx/a", "/m")).toBe(false);
  });
});

describe("ensureMemoryDir", () => {
  it("递归创建", () => {
    const d = path.join(tmp(), "a", "b");
    ensureMemoryDir(d);
    expect(fs.statSync(d).isDirectory()).toBe(true);
  });
});
