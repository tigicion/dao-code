// 单次工具调用的权限裁决。整套规则就这几层,每层只回答一个问题:
//   1 硬黑名单(灾难操作)        → ask,只能"仅本次"允许(任何模式,含 yolo)
//   2 yolo                      → allow
//   3 allow 规则                 → allow
//   4 凭据/密钥文件(文件工具)    → ask
//   5 写工作区边界外的路径        → ask
//   6 MCP 工具(第三方进程)       → ask
//   7 其余                      → allow
// Bash 不做静态分析(正则/AST 猜不准,只会在"问太多"与"漏太多"之间二选一),只过硬黑名单。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRule, ruleMatches } from "./rules.js";
import { toCcIdentity } from "./identity.js";
import { hardlineReason } from "./hardline.js";
import type { PermissionMode } from "./settings.js";

export type AskKind = "hardline" | "credential" | "outside" | "mcp";
export interface Verdict {
  decision: "allow" | "ask";
  kind?: AskKind;
  reason?: string;
}

export interface DecideParams {
  toolName: string;
  argsJson: string;
  mode: PermissionMode;
  /** allow 规则(持久 + 本会话) */
  allow: string[];
  /** 边界目录:工作区根、附加目录、记忆目录、本会话放行的目录(临时目录自动包含) */
  dirs: string[];
  /** 解析相对路径的基准 */
  workspaceRoot: string;
}

const ALLOW: Verdict = { decision: "allow" };
const COMMAND_TOOLS = new Set(["Bash", "Monitor"]);
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "Grep"]); // 参与凭据判定
const WRITE_TOOLS = new Set(["Edit", "Write"]); // 参与边界判定(NotebookEdit 映射为 Edit)

// 执行类工具的命令串;不是执行类工具返回 null。
export function commandOf(toolName: string, argsJson: string): string | null {
  if (!COMMAND_TOOLS.has(toolName)) return null;
  try {
    const c = (JSON.parse(argsJson) as { command?: unknown })?.command;
    return typeof c === "string" ? c : null;
  } catch { return null; }
}

function resolvePath(p: string, root: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(root, p);
}

// realpath(最近的已存在祖先) + 剩余部分:防符号链接把边界内路径引到区外。
function realish(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function within(abs: string, dir: string): boolean {
  return abs === dir || abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

export function inBoundary(abs: string, dirs: string[]): boolean {
  const r = realish(abs);
  return [...dirs, os.tmpdir(), "/tmp"].some((d) => within(r, realish(d)));
}

const HOME = os.homedir();
const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config/gcloud", ".config/gh"]
  .map((d) => path.join(HOME, d));
const SECRET_FILES = new Set([".netrc", ".npmrc", ".pypirc", ".git-credentials", ".dao/config.json"]
  .map((f) => path.join(HOME, f)).concat(["/etc/shadow", "/etc/gshadow", "/etc/sudoers"]));

export function isCredentialPath(abs: string): boolean {
  if (SECRET_FILES.has(abs) || SECRET_DIRS.some((d) => within(abs, d))) {
    return !abs.endsWith(".pub") && !abs.endsWith("known_hosts") && !abs.endsWith("/config.pub");
  }
  const base = path.basename(abs);
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template|dist)$/.test(base)) return true;
  return /^\/etc\/ssh\/ssh_host_\w+_key$/.test(abs);
}

function allowed(p: DecideParams, id: { ccTool: string; value: string } | null, abs: string | null): boolean {
  if (!id) return false;
  return p.allow.some((r) => {
    const rule = parseRule(r);
    return ruleMatches(rule, id) || (abs !== null && ruleMatches(rule, { ccTool: id.ccTool, value: abs }));
  });
}

export function decide(p: DecideParams): Verdict {
  const cmd = commandOf(p.toolName, p.argsJson);
  if (cmd !== null) {
    const r = hardlineReason(cmd);
    if (r) return { decision: "ask", kind: "hardline", reason: r };
  }
  if (p.mode === "bypassPermissions") return ALLOW;
  const id = toCcIdentity(p.toolName, p.argsJson);
  const abs = id && FILE_TOOLS.has(id.ccTool) && id.value ? resolvePath(id.value, p.workspaceRoot) : null;
  if (allowed(p, id, abs)) return ALLOW;
  if (abs !== null && id) {
    if (isCredentialPath(realish(abs)) || isCredentialPath(abs)) return { decision: "ask", kind: "credential", reason: "读写凭据/密钥文件" };
    if (WRITE_TOOLS.has(id.ccTool) && !inBoundary(abs, p.dirs)) return { decision: "ask", kind: "outside", reason: "写入工作区外的路径" };
  }
  if (p.toolName.startsWith("mcp__")) return { decision: "ask", kind: "mcp", reason: "MCP 工具(外部进程)" };
  return ALLOW;
}

// 越界写入要放行的目录:路径所在 git 仓库的根,不在仓库里就取所在目录。
function grantDir(abs: string): string {
  const start = path.dirname(abs);
  for (let cur = start; ; cur = path.dirname(cur)) {
    if (cur === HOME || cur === path.dirname(cur)) break;
    if (fs.existsSync(path.join(cur, ".git"))) return cur;
  }
  return start;
}

// "本会话/始终允许"时记住什么:越界写=目录,凭据=精确文件规则,MCP=工具名;硬黑名单与工具自检 ask 不可记。
export function rememberKey(v: Verdict, toolName: string, argsJson: string, workspaceRoot: string): { rule: string } | { dir: string } | null {
  if (v.decision !== "ask") return null;
  if (v.kind === "mcp") return { rule: toolName };
  const id = toCcIdentity(toolName, argsJson);
  if (!id?.value) return null;
  const abs = resolvePath(id.value, workspaceRoot);
  if (v.kind === "outside") return { dir: grantDir(abs) };
  if (v.kind === "credential") return { rule: `${id.ccTool}(${abs})` };
  return null;
}

// hooks 的 `if` 预过滤:规则式(如 "Bash(git push *)")是否匹配此工具调用。
export function matchesIfClause(ifPattern: string, toolName: string, argsJson: string): boolean {
  const id = toCcIdentity(toolName, argsJson);
  if (!id) return false;
  return ruleMatches(parseRule(ifPattern), id);
}
