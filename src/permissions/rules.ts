// 规则语法 Tool / Tool(specifier)(沿用 CC 写法):allow 规则与 hooks 的 `if` 条件共用。
// specifier 语义随工具:Bash=命令前缀(prog:*)/glob/精确,路径类=gitignore 风格 glob,
// WebFetch=domain:<host>,其余=精确/glob。
import os from "node:os";

export interface ParsedRule {
  tool: string;
  specifier?: string;
}

// 一次工具调用映射到的身份:ccTool=规则里写的工具名,value=用于匹配 specifier 的值。
export interface CallIdentity {
  ccTool: string;
  value: string;
}

// 解析 "Tool" 或 "Tool(specifier)"。specifier 内可含括号/斜杠(取首个 '(' 到末个 ')')。
export function parseRule(s: string): ParsedRule {
  const str = s.trim();
  const open = str.indexOf("(");
  if (open === -1 || !str.endsWith(")")) return { tool: str };
  return { tool: str.slice(0, open), specifier: str.slice(open + 1, -1) };
}

const PATH_TOOLS = new Set(["Read", "Edit", "Write", "LS", "Glob", "Grep"]);

// glob → 正则:** 跨段,* 单段(不跨 /),? 单字符。其余字符转义。
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

function matchPath(specifier: string, value: string): boolean {
  // 绝对 glob 以 // 开头(CC 约定);~/ 展开为家目录。
  let pat = specifier.startsWith("//") ? specifier.slice(1) : specifier;
  if (pat.startsWith("~/")) pat = os.homedir() + pat.slice(1);
  const re = globToRegExp(pat);
  if (re.test(value)) return true;
  // 无斜杠的模式(如 *.env)按 gitignore 语义匹配任意目录下的同名文件。
  if (!pat.includes("/")) return re.test(value.split("/").pop() ?? value);
  return false;
}

// 词边界前缀:Bash(ls:*) 匹配 "ls -la" 不匹配 "lsof"。
function matchBash(specifier: string, command: string): boolean {
  const cmd = command.trim();
  if (specifier === "*") return true;
  if (specifier.endsWith(":*")) {
    const p = specifier.slice(0, -2);
    return cmd === p || cmd.startsWith(p + " ");
  }
  if (specifier.includes("*")) return globToRegExp(specifier).test(cmd);
  return cmd === specifier.trim();
}

function matchDomain(specifier: string, url: string): boolean {
  const want = specifier.startsWith("domain:") ? specifier.slice(7) : specifier;
  let host: string;
  try { host = new URL(url).hostname; } catch { host = url; }
  return host === want || host.endsWith("." + want);
}

// 单条规则是否命中某次调用。
export function ruleMatches(rule: ParsedRule, id: CallIdentity): boolean {
  if (rule.tool !== id.ccTool) return false;
  if (rule.specifier === undefined) return true; // 裸工具名匹配该工具全部调用
  if (rule.tool === "Bash") return matchBash(rule.specifier, id.value);
  if (rule.tool === "WebFetch") return matchDomain(rule.specifier, id.value);
  if (PATH_TOOLS.has(rule.tool)) return matchPath(rule.specifier, id.value);
  return rule.specifier.includes("*") ? globToRegExp(rule.specifier).test(id.value) : id.value === rule.specifier;
}
