// 统计每轮发给模型的内置工具 payload(函数名+描述+参数 schema 的 JSON 字符数/字节数)。
// 口径:src/tools/ 下所有导出的工具对象注册进 registry(不连 MCP,不含按配置注册的 LSP/RepoMap),
// 取默认模式下真正发给模型的 tools 数组。用法:npx tsx scripts/tool-payload.ts [en]
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ToolRegistry } from "../src/tools/registry.js";
import type { Tool } from "../src/tools/types.js";

const toolsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "tools");
// 按配置/条件注册的不计入默认口径:LSP/RepoMap 需配置开启,ToolSearch 仅在配置了 MCP 时注册。
const CONFIG_GATED = new Set(["LSP", "lsp", "RepoMap", "repo_map", "ToolSearch"]);
const lang = process.argv[2] === "en" ? "en" : "zh";

const registry = new ToolRegistry();
for (const f of readdirSync(toolsDir).sort()) {
  if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
  const mod = (await import(pathToFileURL(path.join(toolsDir, f)).href)) as Record<string, unknown>;
  for (const v of Object.values(mod)) {
    const t = v as Partial<Tool> | null;
    if (t && typeof t === "object" && typeof t.name === "string" && typeof t.handler === "function" && t.schema) {
      if (!CONFIG_GATED.has(t.name)) registry.register(t as Tool);
    }
  }
}

const visible = registry.visibleApiTools(lang);
// 字符数是设计目标的口径(≤7000);字节数供参考(中文 3 字节)。
let chars = 0;
let bytes = 0;
console.log(`${"tool".padEnd(18)} ${"chars".padStart(6)} ${"bytes".padStart(6)}`);
for (const t of visible) {
  const s = JSON.stringify(t);
  chars += s.length;
  bytes += Buffer.byteLength(s);
  console.log(`${t.function.name.padEnd(18)} ${String(s.length).padStart(6)} ${String(Buffer.byteLength(s)).padStart(6)}`);
}
console.log(`${"TOTAL".padEnd(18)} ${String(chars).padStart(6)} ${String(bytes).padStart(6)}  (${visible.length} tools)`);
