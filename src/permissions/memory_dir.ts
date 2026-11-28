// 记忆目录免审批判定:模型对自己的记忆文件(~/.dao/projects/<slug>/memory/)做编辑与"忘掉"
// 不该每次弹审批。只认最窄的形态,任何不满足一律返回 false(回落原有判定,不是拒绝)。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toCcIdentity } from "./identity.js";
import { isUnderDir, isRealUnderDir } from "../memory/memory_dir.js";

// Edit/Write/NotebookEdit 的目标是记忆目录内的绝对路径。
export function isMemoryDirEdit(toolName: string, argsJson: string, memoryDir: string): boolean {
  const id = toCcIdentity(toolName, argsJson);
  if (!id || (id.ccTool !== "Edit" && id.ccTool !== "Write")) return false;
  if (!path.isAbsolute(id.value)) return false;
  return isRealUnderDir(id.value, memoryDir); // 防记忆目录内的符号链接把写入引到区外
}

const UNSAFE_ARG = /[*?[\]{}$`]/;

// 单个简单 `rm [-f] <绝对路径>...`,每个路径 realpath 后都是记忆目录内的普通文件(非符号链接)。
export async function isMemoryDirRm(command: string, memoryDir: string, home: string = os.homedir()): Promise<boolean> {
  try {
    const { parseForSecurity } = await import("./bash/ast.js");
    const r = await parseForSecurity(command);
    if (r.kind !== "simple" || r.commands.length !== 1) return false;
    const c = r.commands[0]!;
    if (c.envVars.length || c.redirects.length || c.argv[0] !== "rm") return false;
    const paths: string[] = [];
    for (const arg of c.argv.slice(1)) {
      if (arg.startsWith("-")) {
        if (arg !== "-f") return false;
        continue;
      }
      paths.push(arg);
    }
    if (!paths.length) return false;
    // 原始命令文本也查一遍:argv 已解析掉引号,glob/变量可能藏在引号外被展开。
    if (UNSAFE_ARG.test(c.text)) return false;
    const realMem = fs.realpathSync(memoryDir);
    for (const raw of paths) {
      if (UNSAFE_ARG.test(raw)) return false;
      const p = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
      if (!path.isAbsolute(p)) return false;
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      if (!isUnderDir(fs.realpathSync(p), realMem)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
