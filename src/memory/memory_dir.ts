// 文件记忆的目录定位与索引读取(照 Claude Code auto-memory)。
// 记忆目录:~/.dao/projects/<slug>/memory/,slug = git 根绝对路径把 "/" 换成 "-";
// 不在 git 仓库里则用 workspaceRoot。记忆文件格式只由系统提示约定,这里不解析。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 从 start 向上找含 .git(目录或文件——worktree 的 .git 是文件)的目录;到根仍无返回 null。
export function findGitRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function memoryDirFor(workspaceRoot: string, home: string = os.homedir()): string {
  const root = findGitRoot(workspaceRoot) ?? path.resolve(workspaceRoot);
  return path.join(home, ".dao", "projects", root.replaceAll("/", "-"), "memory");
}

export function ensureMemoryDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 建不了目录不影响会话;模型写入时会自然报错 */
  }
}

// 读 <dir>/MEMORY.md;不存在/读失败 → 空。超过 maxLines 只取前 maxLines 行。
export function loadMemoryIndex(dir: string, maxLines = 200): { text: string; truncated: boolean } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8");
  } catch {
    return { text: "", truncated: false };
  }
  const lines = raw.replace(/\s+$/, "").split("\n");
  if (lines.length === 1 && lines[0] === "") return { text: "", truncated: false };
  if (lines.length <= maxLines) return { text: lines.join("\n"), truncated: false };
  return { text: lines.slice(0, maxLines).join("\n"), truncated: true };
}

// abs 是否严格位于 dir 之下(不含 dir 本身);纯字符串判断,两边先 resolve。
export function isUnderDir(abs: string, dir: string): boolean {
  const a = path.resolve(abs);
  const d = path.resolve(dir);
  return a.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}
