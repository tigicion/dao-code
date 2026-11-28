import { promises as fs, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname as pathDirname } from "node:path";

// 权限模式只有两个:default(工作区内放行、越界/凭据/MCP/硬黑名单才问)与 bypassPermissions(=yolo,
// 只剩硬黑名单要确认)。plan 只读规划不是权限模式,由 session.mode + 工具过滤保证。
export type PermissionMode = "default" | "bypassPermissions";

export interface PermissionsConfig {
  /** 放行规则:Tool / Tool(specifier),如 mcp__github__create_issue、Read(/abs/path/.env)。 */
  allow: string[];
  /** 工作区之外也算边界内(可写)的目录。 */
  additionalDirectories: string[];
  defaultMode?: PermissionMode;
}

export function emptyPermissions(): PermissionsConfig {
  return { allow: [], additionalDirectories: [] };
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// 旧版字段(已废弃):读到时只提示,不生效。
export const LEGACY_PERMISSION_KEYS = ["deny", "ask", "autoMode", "bashClassifier"] as const;

export function parseMode(v: unknown): PermissionMode | undefined {
  if (v === "bypassPermissions" || v === "yolo") return "bypassPermissions";
  if (v === "default" || v === "auto" || v === "plan") return "default"; // 旧值一律归到 default
  return undefined;
}

// 从一个 settings.json 文件内容解析出 permissions 块;缺失/损坏 → 空配置(容错)。
export function parseSettings(raw: string): PermissionsConfig & { legacy: string[] } {
  let obj: any;
  try { obj = JSON.parse(raw); } catch { return { ...emptyPermissions(), legacy: [] }; }
  const p = obj?.permissions ?? {};
  const cfg: PermissionsConfig & { legacy: string[] } = {
    allow: arr(p.allow),
    additionalDirectories: arr(p.additionalDirectories),
    legacy: LEGACY_PERMISSION_KEYS.filter((k) => p[k] !== undefined && !(Array.isArray(p[k]) && p[k].length === 0)),
  };
  const m = parseMode(p.defaultMode);
  if (m) cfg.defaultMode = m;
  return cfg;
}

// 企业托管策略文件(最高优先级,参考 managed-settings.json)。平台可注入便于测试。
export function enterpriseSettingsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "/Library/Application Support/DaoCode/managed-settings.json";
  if (platform === "win32") return "C:/ProgramData/DaoCode/managed-settings.json";
  return "/etc/dao/managed-settings.json";
}

// 从命令行参数抽取权限设置,并返回剔除了这些 flag(及其取值)后的剩余参数。
// 支持:--allow <rule> / --add-dir <path>(可重复)、--permission-mode <mode>。
export function extractCliPermissions(args: string[]): { config: PermissionsConfig; rest: string[] } {
  const config = emptyPermissions();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = args[i + 1];
    if (a === "--allow" && val !== undefined) { config.allow.push(val); i++; }
    else if (a === "--add-dir" && val !== undefined) { config.additionalDirectories.push(val); i++; }
    else if (a === "--permission-mode" && val !== undefined) {
      const m = parseMode(val);
      if (m) config.defaultMode = m;
      i++;
    } else rest.push(a);
  }
  return { config, rest };
}

const uniq = (xs: string[]): string[] => [...new Set(xs)];

// 多层配置合并(数组顺序 = 低→高优先级):列表取并集,defaultMode 取最高层定义者。
export function mergePermissions(tiers: PermissionsConfig[]): PermissionsConfig {
  const out = emptyPermissions();
  for (const t of tiers) {
    out.allow.push(...t.allow);
    out.additionalDirectories.push(...t.additionalDirectories);
    if (t.defaultMode) out.defaultMode = t.defaultMode;
  }
  out.allow = uniq(out.allow);
  out.additionalDirectories = uniq(out.additionalDirectories);
  return out;
}

type ListKey = "allow" | "additionalDirectories";

function readObj(file: string): any {
  try {
    const o = JSON.parse(readFileSync(file, "utf8"));
    return typeof o === "object" && o !== null ? o : {};
  } catch { return {}; }
}

// 往某个 settings.json 的 permissions[key] 追加一项(去重);文件不存在则新建,保留其它字段。
export function appendPermissionSync(file: string, key: ListKey, value: string): void {
  const obj = readObj(file);
  obj.permissions ??= {};
  const list: string[] = Array.isArray(obj.permissions[key]) ? obj.permissions[key] : [];
  if (!list.includes(value)) list.push(value);
  obj.permissions[key] = list;
  mkdirSync(pathDirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
}

// 从某个 settings.json 的 permissions[key] 移除一项;返回是否找到并删除。
export function removePermissionSync(file: string, key: ListKey, value: string): boolean {
  const obj = readObj(file);
  const list: string[] = Array.isArray(obj.permissions?.[key]) ? obj.permissions[key] : [];
  const idx = list.indexOf(value);
  if (idx === -1) return false;
  list.splice(idx, 1);
  obj.permissions[key] = list;
  writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
  return true;
}

// 来源映射:"allow:<rule>" / "additionalDirectories:<dir>" -> 文件路径(供 /permissions remove 定位)。
export type RuleSourceMap = Map<string, string>;

export interface SourcedPermissions {
  config: PermissionsConfig;
  sources: RuleSourceMap;
  /** 含已废弃字段的文件 -> 字段名 */
  legacy: { file: string; keys: string[] }[];
}

// 按给定文件路径(低->高优先级)读取并合并;缺失的文件跳过。
export async function loadPermissions(files: string[]): Promise<SourcedPermissions> {
  const tiers: PermissionsConfig[] = [];
  const sources: RuleSourceMap = new Map();
  const legacy: { file: string; keys: string[] }[] = [];
  for (const f of files) {
    const raw = await fs.readFile(f, "utf8").catch(() => null);
    if (raw === null) continue;
    const { legacy: keys, ...cfg } = parseSettings(raw);
    tiers.push(cfg);
    if (keys.length) legacy.push({ file: f, keys });
    for (const r of cfg.allow) sources.set(`allow:${r}`, f);
    for (const d of cfg.additionalDirectories) sources.set(`additionalDirectories:${d}`, f);
  }
  return { config: mergePermissions(tiers), sources, legacy };
}
