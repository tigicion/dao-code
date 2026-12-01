import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readGitHead } from "./git_head.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "githead-"));

describe("readGitHead", () => {
  it("普通仓库:读出当前分支(含子目录向上查找)", () => {
    const root = tmp();
    mkdirSync(path.join(root, ".git"));
    writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/feat/x\n");
    mkdirSync(path.join(root, "sub"));
    expect(readGitHead(root)).toEqual({ isRepo: true, branch: "feat/x" });
    expect(readGitHead(path.join(root, "sub"))).toEqual({ isRepo: true, branch: "feat/x" });
  });

  it("分离 HEAD:是仓库但无分支", () => {
    const root = tmp();
    mkdirSync(path.join(root, ".git"));
    writeFileSync(path.join(root, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(readGitHead(root)).toEqual({ isRepo: true });
  });

  it("worktree:.git 是 gitdir 文件", () => {
    const root = tmp();
    const gd = path.join(root, "real-gitdir");
    mkdirSync(gd);
    writeFileSync(path.join(gd, "HEAD"), "ref: refs/heads/wt\n");
    const wt = path.join(root, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, ".git"), "gitdir: ../real-gitdir\n");
    expect(readGitHead(wt)).toEqual({ isRepo: true, branch: "wt" });
  });

  it("非仓库", () => {
    expect(readGitHead(tmp()).isRepo).toBe(false);
  });
});
