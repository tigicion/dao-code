import { promises as fs } from "node:fs";
import path from "node:path";
import type { ToolContext } from "../tools/types.js";

// Agent 来源
export type AgentSource = "built-in" | "userSettings" | "projectSettings";

// 基础字段(所有来源共用)。自定义 agent(.md)只认 name/description/tools/model + 正文;
// disallowedTools / omitClaudeMd 只供内置 agent 使用(explore 的只读限制、省略项目指令)。
export interface BaseAgentDef {
  agentType: string;
  whenToUse: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  omitClaudeMd?: boolean;
  source: AgentSource;
  filename?: string;
  baseDir?: string;
}

// 内置 agent
export interface BuiltInAgentDef extends BaseAgentDef {
  source: "built-in";
  getSystemPrompt: (params: { toolUseContext: ToolContext }) => string;
}

// 自定义 agent
export interface CustomAgentDef extends BaseAgentDef {
  source: "userSettings" | "projectSettings";
  getSystemPrompt: () => string;
}

export type AgentDef = BuiltInAgentDef | CustomAgentDef;

// ---- frontmatter 解析 ----
// 只做单行 key: value;旧格式里的 hooks/mcpServers/skills 等字段读到也忽略。
function parseFrontmatter(raw: string): { fm: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: raw };
  const fm: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { fm, body: (m[2] ?? "").trim() };
}

export function parseAgentDef(filename: string, raw: string, source: "userSettings" | "projectSettings" = "userSettings"): CustomAgentDef | null {
  const { fm, body } = parseFrontmatter(raw);
  const name = fm.name?.trim();
  if (!name || !body) return null;

  // tools: 逗号分隔;"*" 或省略 = 全部工具;"!名字" 表示排除。
  const toolsRaw = fm.tools ?? fm["allowed-tools"] ?? fm.allowedtools ?? "";
  const tokens = toolsRaw ? toolsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const exclude = tokens.filter((t) => t.startsWith("!")).map((t) => t.slice(1).trim()).filter(Boolean);
  const include = tokens.filter((t) => t !== "*" && !t.startsWith("!"));
  const tools = include.length > 0 && !tokens.includes("*") ? include : undefined;

  const modelRaw = fm.model?.trim();
  const model = modelRaw ? (modelRaw.toLowerCase() === "inherit" ? "inherit" : modelRaw) : undefined;

  return {
    agentType: name,
    whenToUse: fm.description ?? "",
    ...(tools !== undefined ? { tools } : {}),
    ...(exclude.length > 0 ? { disallowedTools: exclude } : {}),
    ...(model !== undefined ? { model } : {}),
    getSystemPrompt: () => body,
    source,
    filename,
  };
}

export async function loadAgentDefsFrom(dir: string, source: "userSettings" | "projectSettings" = "userSettings"): Promise<CustomAgentDef[]> {
  let names: string[];
  try { names = await fs.readdir(dir); } catch { return []; }
  const out: CustomAgentDef[] = [];
  for (const f of names) {
    if (!f.endsWith(".md")) continue;
    const raw = await fs.readFile(path.join(dir, f), "utf8").catch(() => "");
    const def = parseAgentDef(f.slice(0, -3), raw, source);
    if (def) out.push(def);
  }
  return out;
}

export async function loadAgentDefs(
  projectDir: string,
  userDir: string,
  pluginDirs: string[] = [],
): Promise<AgentDef[]> {
  const plugins = (await Promise.all(pluginDirs.map((d) => loadAgentDefsFrom(d, "projectSettings")))).flat();
  const [user, project] = await Promise.all([
    loadAgentDefsFrom(userDir, "userSettings"),
    loadAgentDefsFrom(projectDir, "projectSettings"),
  ]);
  const byName = new Map<string, AgentDef>();
  for (const d of plugins) byName.set(d.agentType, d);
  for (const d of user) byName.set(d.agentType, d);
  for (const d of project) byName.set(d.agentType, d);
  return [...byName.values()];
}

// 判断 agent 是否内置
export function isBuiltInAgent(agent: AgentDef): agent is BuiltInAgentDef {
  return agent.source === "built-in";
}
