import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ToolRegistry } from "../../tools/registry.js";
import { McpManager, type ElicitHandler, type McpServerConfig } from "../mcp.js";

export const FAKE = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));

// 起一个 McpManager 并 init;调用方负责 mgr.close()。
export async function startMgr(servers: Record<string, McpServerConfig>, onElicit?: ElicitHandler) {
  const registry = new ToolRegistry();
  const disabledFile = path.join(mkdtempSync(path.join(os.tmpdir(), "dao-mcp-")), "mcp_state.json");
  const mgr = new McpManager(registry, { mcpServers: servers }, { disabledFile, onElicit });
  await mgr.init();
  return { registry, mgr };
}
