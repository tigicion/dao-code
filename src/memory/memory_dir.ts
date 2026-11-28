// 文件记忆的目录定位与索引读取(照 Claude Code auto-memory)。
// 记忆目录:~/.dao/projects/<slug>/memory/,slug = git 根绝对路径把 "/" 换成 "-";
// 不在 git 仓库里则用 workspaceRoot。记忆文件格式只由系统提示约定,这里不解析。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// linked worktree 的 .git 是文件("gitdir: <主仓库>/.git/worktrees/<名>"),该目录下 commondir
// 指向主仓库的 .git;取其父目录 = 主仓库根,使 worktree 与主仓库共用一份记忆。解析不了返回 null。
function mainRepoOfWorktree(dotGitFile: string): string | null {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGitFile, "utf8"));
    if (!m) return null;
    const gitdir = path.resolve(path.dirname(dotGitFile), m[1]!.trim());
    const common = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
    return path.dirname(path.resolve(gitdir, common));
  } catch {
    return null;
  }
}

// 从 start 向上找含 .git 的目录;worktree(.git 是文件)解析到主仓库根;到根仍无返回 null。
export function findGitRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      if (fs.statSync(dotGit).isFile()) return mainRepoOfWorktree(dotGit) ?? dir;
      return dir;
    }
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

// 按真实路径判断 abs 是否严格位于 dir 之下(防符号链接逃逸):先过字符串判断;
// 目标已存在 → 不能是符号链接,且 realpath 在 realpath(dir) 之下;
// 目标不存在 → 取最近的已存在祖先 realpath 后拼回剩余部分再判断。任何异常返回 false。
export function isRealUnderDir(abs: string, dir: string): boolean {
  if (!isUnderDir(abs, dir)) return false;
  try {
    const realDir = fs.realpathSync(dir);
    const target = path.resolve(abs);
    let st: fs.Stats | null = null;
    try { st = fs.lstatSync(target); } catch { /* 不存在 */ }
    if (st) {
      if (st.isSymbolicLink()) return false;
      return isUnderDir(fs.realpathSync(target), realDir);
    }
    let ancestor = path.dirname(target);
    const rest: string[] = [path.basename(target)];
    while (!fs.existsSync(ancestor)) {
      rest.unshift(path.basename(ancestor));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
    }
    return isUnderDir(path.join(fs.realpathSync(ancestor), ...rest), realDir);
  } catch {
    return false;
  }
}
