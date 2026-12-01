import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface GitHead {
  isRepo: boolean;
  branch?: string; // 分离 HEAD 时为空
}

// 同步读 .git/HEAD(不 spawn git):从 dir 向上找 .git,兼容 worktree/子模块里 .git 是 "gitdir: ..." 文件的情况。
export function readGitHead(dir: string): GitHead {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const dotGit = path.join(d, ".git");
    try {
      let gitDir = dotGit;
      if (statSync(dotGit).isFile()) {
        const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
        if (!m) return { isRepo: false };
        gitDir = path.resolve(d, m[1]!.trim());
      }
      const head = readFileSync(path.join(gitDir, "HEAD"), "utf8");
      const branch = head.match(/^ref: refs\/heads\/(.+)$/m)?.[1]?.trim();
      return branch ? { isRepo: true, branch } : { isRepo: true };
    } catch {
      /* 本层没有 .git 或读不到,继续向上 */
    }
    if (path.dirname(d) === d) return { isRepo: false };
  }
}
