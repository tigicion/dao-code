import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ElicitRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";

// MCP(Model Context Protocol)集成:连配置里的 MCP server,发现其工具/资源/提示并注册进工具表,
// 让 dao 能用生态里的 MCP server(GitHub/DB/浏览器等)。配置 .dao/mcp.json(Claude Desktop 同格式):
//   stdio:{ "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": {...} } }
//   http :{ "remote": { "type": "http", "url": "https://…/mcp", "headers": { "Authorization": "Bearer …" } } }
//   sse  :{ "remote": { "type": "sse",  "url": "https://…/sse" } }

export interface McpServerConfig {
  // -- stdio(本地子进程)--
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // -- http / sse(远程)--有 url 即走 HTTP;type:"sse" 用 SSE,否则 Streamable HTTP --
  type?: "stdio" | "http" | "sse";
  url?: string;
  headers?: Record<string, string>;
}
export interface McpConfig {
  mcpServers?: Record<string, McpServerConfig>;
}

export async function loadMcpConfig(files: string[]): Promise<McpConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const f of files) {
    try {
      const cfg = JSON.parse(await fs.readFile(f, "utf8")) as McpConfig;
      Object.assign(servers, cfg.mcpServers ?? {});
    } catch {
      /* 不存在/非法 -> 跳过 */
    }
  }
  return { mcpServers: servers };
}

// elicitation:server 中途要用户提供结构化输入。dao 把它转给 onElicit 回调(接 ask 层);未提供则婉拒。
export interface ElicitResponse {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}
export type ElicitHandler = (message: string, requestedSchema: Record<string, unknown>) => Promise<ElicitResponse>;

// server 状态(供 /mcp 命令展示)。tools = 该 server 注册进工具表的工具数(含合成的 resource/prompt 工具)。
export interface McpServerStatus {
  name: string;
  tools: number;
  ok: boolean;
  disabled?: boolean;
  error?: string;
}

// 连接错误(server 崩了/管道断了):据此触发重连。普通工具错误不重连(避免掩盖)。
export function isConnError(e: unknown): boolean {
  const m = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /closed|not connected|disconnected|EPIPE|ECONNRESET|terminated|write after end|broken pipe|transport/i.test(m);
}

// 工具名必须满足 ^[A-Za-z0-9_-]{1,64}$,否则整轮请求被 API 拒。非法字符换 _,超长截断加短哈希。
// server 段先限到 32 字符,保证 `mcp__<server>__` 前缀完整(按前缀注销/统计依赖它)。
const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
const clamp = (s: string, max: number, key: string) =>
  s.length <= max ? s : `${s.slice(0, max - 9)}_${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;
export function mcpServerPrefix(server: string): string {
  return `mcp__${clamp(clean(server), 32, server)}__`;
}
export function mcpToolName(server: string, tool: string): string {
  const prefix = mcpServerPrefix(server);
  return prefix + clamp(clean(tool), 64 - prefix.length, `${server}\0${tool}`);
}

// 工具结果:text 拼接;图片/音频只留占位(base64 不进上下文);内嵌 resource 按 resource 渲染;
// isError 加前缀,别让模型把失败当成功。
type Block = { type: string; text?: string; mimeType?: string; resource?: unknown };
export function unpack(res: unknown): string {
  const r = res as { content?: Block[]; isError?: boolean } | undefined;
  const text = (r?.content ?? [])
    .map((c) => {
      if (c.type === "text") return c.text ?? "";
      if (c.type === "image" || c.type === "audio") return `[${c.type === "image" ? "图片" : "音频"} ${c.mimeType ?? "?"},内容已省略]`;
      if (c.type === "resource" && c.resource) return unpackResource({ contents: [c.resource] });
      return JSON.stringify(c);
    })
    .join("\n")
    .trim();
  if (r?.isError) return `[MCP 工具报错]\n${text || "(无输出)"}`;
  return text || "(无输出)";
}

// resource 读取结果:contents[] 里的 text 拼接;二进制(blob)标注 mime,不倒进上下文。
export function unpackResource(res: unknown): string {
  const contents = ((res as { contents?: unknown })?.contents as Array<{ uri?: string; text?: string; blob?: string; mimeType?: string }>) ?? [];
  const parts = contents.map((c) => (c.text != null ? c.text : c.blob != null ? `[二进制内容 ${c.mimeType ?? "?"}${c.uri ? ` @ ${c.uri}` : ""}]` : ""));
  return parts.join("\n").trim() || "(无内容)";
}

// prompt 模板渲染结果:messages[] 渲染成「role: text」。
export function unpackPrompt(res: unknown): string {
  const messages = ((res as { messages?: unknown })?.messages as Array<{ role?: string; content?: { type?: string; text?: string } }>) ?? [];
  const lines = messages.map((m) => `${m.role ?? "?"}: ${m.content?.type === "text" ? (m.content.text ?? "") : JSON.stringify(m.content)}`);
  return lines.join("\n").trim() || "(空模板)";
}

// disabled 状态持久化文件路径(~/.dao/mcp_state.json)。
async function loadDisabledSet(file: string): Promise<Set<string>> {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as { disabled?: string[] };
    return new Set(raw.disabled ?? []);
  } catch { return new Set(); }
}
async function saveDisabledSet(file: string, set: Set<string>): Promise<void> {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true }); // 全新环境 ~/.dao 可能还不存在
    await fs.writeFile(file, JSON.stringify({ disabled: [...set] }, null, 2));
  } catch { /* 写不了就算了 */ }
}

function makeTransport(sc: McpServerConfig): Transport {
  if (sc.url) {
    const u = new URL(sc.url);
    const reqInit = sc.headers ? { requestInit: { headers: sc.headers } } : undefined;
    return sc.type === "sse" ? new SSEClientTransport(u, reqInit) : new StreamableHTTPClientTransport(u, reqInit);
  }
  return new StdioClientTransport({
    command: sc.command ?? "",
    args: sc.args ?? [],
    env: { ...(process.env as Record<string, string>), ...(sc.env ?? {}) },
  });
}

// 单个 server 的连接。client 在崩溃自愈时会被替换;reconnecting 让并发失败的调用共享同一次重连。
interface Holder {
  name: string;
  config: McpServerConfig;
  client: Client;
  reconnecting?: Promise<Client>;
  reconnects: number;
  closed: boolean;
}

// MCP 运行时管理器:启动并行连接、toggle/reconnect/add、tools/list_changed 同步、崩溃自愈。
// 持有 ToolRegistry,连接/断开时自动 register/unregister。MCP 工具默认 deferred(见 registry.isMcpVisible),
// 不碰固定前缀 -- 前缀缓存安全。
export class McpManager {
  #holders = new Map<string, Holder>();
  #errors = new Map<string, string>(); // 最近一次连接失败的原因(供 /mcp 展示)
  private disabledSet = new Set<string>();
  private disabledFile: string;
  private config: McpConfig;
  private registry: ToolRegistry;
  private onElicit?: ElicitHandler;
  // 连接/断开时通知 index.ts 注入 system 消息(尾部,不碰前缀)。
  onServerChange?: (notice: string) => void;

  constructor(registry: ToolRegistry, config: McpConfig, opts?: { onElicit?: ElicitHandler; disabledFile?: string }) {
    this.registry = registry;
    this.config = config;
    this.onElicit = opts?.onElicit;
    this.disabledFile = opts?.disabledFile ?? path.join(process.env.HOME ?? "", ".dao", "mcp_state.json");
  }

  /** 已连接的 server 数 */
  get connectedCount(): number { return this.#holders.size; }
  /** 某 server 崩溃自愈的次数(观测/测试用) */
  reconnectCount(name: string): number { return this.#holders.get(name)?.reconnects ?? 0; }

  // 启动时并行连接全部未禁用的 server(慢的/挂的不拖累其它),但按配置顺序注册工具——
  // 工具表插入顺序决定发给模型的 tools 顺序,保持跨会话稳定才不破坏前缀缓存。
  async init(): Promise<void> {
    this.disabledSet = await loadDisabledSet(this.disabledFile);
    const entries = Object.entries(this.config.mcpServers ?? {}).filter(([n]) => !this.disabledSet.has(n));
    const opened = await Promise.allSettled(entries.map(([n, sc]) => this.open(n, sc)));
    opened.forEach((r, i) => {
      if (r.status === "fulfilled") this.attach(r.value.holder, r.value.tools);
      else this.#errors.set(entries[i]![0], errMsg(r.reason));
    });
  }

  // 连接单个 server 并注册其工具。失败记进 #errors 并抛出。
  async connectServer(name: string, sc: McpServerConfig): Promise<void> {
    if (this.#holders.has(name)) return;
    try {
      const { holder, tools } = await this.open(name, sc);
      this.attach(holder, tools);
    } catch (e) {
      this.#errors.set(name, errMsg(e));
      throw e;
    }
  }

  private async makeClient(sc: McpServerConfig): Promise<Client> {
    const client = new Client({ name: "dao-code", version: "0.1.1" }, { capabilities: { elicitation: {} } });
    if (this.onElicit) {
      const onElicit = this.onElicit;
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        const p = req.params as { message: string; requestedSchema?: Record<string, unknown> };
        const r = await onElicit(p.message, p.requestedSchema ?? {});
        return r.content ? { action: r.action, content: r.content } : { action: r.action };
      });
    }
    await client.connect(makeTransport(sc));
    return client;
  }

  // 握手 + 枚举工具。枚举失败则关掉 client 再抛,不留半初始化的 holder。
  private async open(name: string, sc: McpServerConfig): Promise<{ holder: Holder; tools: Tool[] }> {
    const client = await this.makeClient(sc);
    const holder: Holder = { name, config: sc, client, reconnects: 0, closed: false };
    try {
      return { holder, tools: await this.buildTools(holder) };
    } catch (e) {
      await client.close().catch(() => {});
      throw e;
    }
  }

  private attach(holder: Holder, tools: Tool[]): void {
    this.#holders.set(holder.name, holder);
    this.#errors.delete(holder.name);
    for (const t of tools) this.registry.register(t);
    this.bindNotifications(holder);
  }

  // 崩溃自愈:fn 抛连接错误 -> 重连(并发失败者共享同一次重连)-> 重试一次。
  private async call<T>(h: Holder, fn: (c: Client) => Promise<T>): Promise<T> {
    const c = h.client;
    try {
      return await fn(c);
    } catch (e) {
      if (!isConnError(e) || h.closed) throw e;
      if (h.client === c) {
        h.reconnecting ??= (async () => {
          await c.close().catch(() => {});
          const nc = await this.makeClient(h.config);
          if (h.closed) { await nc.close().catch(() => {}); throw e; } // 期间被断开:别留孤儿进程
          h.client = nc;
          h.reconnects++;
          this.bindNotifications(h); // 通知处理器绑在旧 client 上,换新 client 要重绑
          return nc;
        })().finally(() => { h.reconnecting = undefined; });
      }
      return await fn(h.reconnecting ? await h.reconnecting : h.client);
    }
  }

  // 为一个 server 构建 dao 工具(原生 tools + 按能力合成的 resource/prompt 工具)。
  private async buildTools(h: Holder): Promise<Tool[]> {
    const server = h.name;
    const caps = h.client.getServerCapabilities();
    const call = <T>(fn: (c: Client) => Promise<T>) => this.call(h, fn);
    const mk = (toolName: string, description: string, apiParameters: object, schema: z.ZodTypeAny, handler: (args: any) => Promise<string>): Tool => ({
      name: mcpToolName(server, toolName),
      description,
      schema,
      apiParameters,
      capability: "network",
      approval: "suggest",
      handler,
    });
    const noArgs = { type: "object", properties: {} };

    const { tools: listed } = await h.client.listTools();
    const tools = listed.map((t) =>
      mk(t.name, t.description ?? `MCP ${server} 工具 ${t.name}`, (t.inputSchema as object) ?? noArgs, z.record(z.unknown()),
        async (args: Record<string, unknown>) => unpack(await call((c) => c.callTool({ name: t.name, arguments: args })))),
    );

    // resource/prompt 列表通过 list_* 实时查询,不塞进描述——列表变化无需重建工具。
    if (caps?.resources) {
      const listName = mcpToolName(server, "list_resources");
      tools.push(
        mk("list_resources", `列出 MCP server「${server}」当前暴露的全部 resource(uri + 名称,实时查询)。`, noArgs, z.object({}), async () => {
          const r = await call((c) => c.listResources());
          const items = r.resources.map((x) => (x.name ? `${x.uri}(${x.name})` : x.uri));
          return items.length ? items.join("\n") : "(server 未列出任何 resource)";
        }),
        mk("read_resource", `读取 MCP server「${server}」的一个 resource(按 uri)。先用 ${listName} 查可用 uri。`,
          { type: "object", properties: { uri: { type: "string", description: "resource 的 uri" } }, required: ["uri"] },
          z.object({ uri: z.string() }),
          async (args: { uri: string }) => unpackResource(await call((c) => c.readResource({ uri: args.uri })))),
      );
    }
    if (caps?.prompts) {
      const listName = mcpToolName(server, "list_prompts");
      tools.push(
        mk("list_prompts", `列出 MCP server「${server}」当前暴露的全部 prompt 模板(name + 说明,实时查询)。`, noArgs, z.object({}), async () => {
          const r = await call((c) => c.listPrompts());
          const items = r.prompts.map((x) => (x.description ? `${x.name}(${x.description})` : x.name));
          return items.length ? items.join("\n") : "(server 未列出任何 prompt)";
        }),
        mk("get_prompt", `取 MCP server「${server}」的 prompt 模板(按 name,可带 arguments 字符串映射)。先用 ${listName} 查可用 name。`,
          { type: "object", properties: { name: { type: "string" }, arguments: { type: "object", description: "模板参数(字符串映射)" } }, required: ["name"] },
          z.object({ name: z.string(), arguments: z.record(z.string()).optional() }),
          async (args: { name: string; arguments?: Record<string, string> }) =>
            unpackPrompt(await call((c) => c.getPrompt({ name: args.name, arguments: args.arguments ?? {} })))),
      );
    }
    return tools;
  }

  // 只有原生工具列表变化需要重建;resource/prompt 列表由 list_* 实时查,与工具集合无关。
  private bindNotifications(h: Holder): void {
    if (!h.client.getServerCapabilities()?.tools?.listChanged) return;
    h.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        const tools = await this.buildTools(h);
        this.registry.unregisterByPrefix(mcpServerPrefix(h.name));
        for (const t of tools) this.registry.register(t);
        this.onServerChange?.(`MCP server「${h.name}」工具列表已更新(当前 ${tools.length} 个工具)。`);
      } catch { /* 通知处理失败不影响会话 */ }
    });
  }

  // 断开单个 server:从 ToolRegistry 移除其工具 + 关闭 client。
  async disconnectServer(name: string): Promise<void> {
    const h = this.#holders.get(name);
    if (!h) return;
    h.closed = true;
    this.#holders.delete(name);
    this.registry.unregisterByPrefix(mcpServerPrefix(name));
    await h.client.close().catch(() => {});
  }

  // 重连:断开旧连接 -> 重新连接 -> 注册新工具。
  async reconnect(name: string): Promise<void> {
    if (this.disabledSet.has(name)) {
      // 禁用的 server 重连会让工具回到本会话,但持久化状态仍是禁用,行为与状态对不上。
      this.onServerChange?.(`MCP server「${name}」当前是禁用状态,重连前请先用 /mcp toggle ${name} on 启用。`);
      return;
    }
    const config = this.#holders.get(name)?.config ?? this.config.mcpServers?.[name];
    if (!config) throw new Error(`MCP server ${name} not found`);
    await this.disconnectServer(name);
    await this.connectServer(name, config);
    this.onServerChange?.(`MCP server「${name}」已重新连接。`);
  }

  // toggle enable/disable(持久化)。
  async toggle(name: string, on: boolean): Promise<void> {
    if (on) {
      this.disabledSet.delete(name);
      const config = this.config.mcpServers?.[name];
      if (config) await this.connectServer(name, config);
      this.onServerChange?.(`MCP server「${name}」已启用。`);
    } else {
      this.disabledSet.add(name);
      await this.disconnectServer(name);
      this.onServerChange?.(`MCP server「${name}」已禁用。`);
    }
    await saveDisabledSet(this.disabledFile, this.disabledSet);
  }

  // 运行时添加新 server:更新配置 + 持久化到第一个配置文件 + 连接。
  async addServer(name: string, config: McpServerConfig, configFiles?: string[]): Promise<void> {
    this.config.mcpServers ??= {};
    this.config.mcpServers[name] = config;
    const f = configFiles?.[0];
    if (f) {
      try {
        const existing = JSON.parse(await fs.readFile(f, "utf8").catch(() => "{}")) as McpConfig;
        (existing.mcpServers ??= {})[name] = config;
        await fs.writeFile(f, JSON.stringify(existing, null, 2));
      } catch { /* 持久化失败不阻塞连接 */ }
    }
    await this.connectServer(name, config);
    this.onServerChange?.(`MCP server「${name}」已添加并连接。`);
  }

  // server 状态列表(供 /mcp 命令展示)。
  getServerStatus(): McpServerStatus[] {
    const names = new Set([...Object.keys(this.config.mcpServers ?? {}), ...this.#holders.keys()]);
    return [...names].map((name): McpServerStatus => {
      if (this.#holders.has(name)) return { name, tools: this.registry.countByPrefix(mcpServerPrefix(name)), ok: true };
      if (this.disabledSet.has(name)) return { name, tools: 0, ok: false, disabled: true };
      return { name, tools: 0, ok: false, error: this.#errors.get(name) ?? "未连接" };
    });
  }

  // 关闭全部连接。
  async close(): Promise<void> {
    const hs = [...this.#holders.values()];
    this.#holders.clear();
    await Promise.all(hs.map(async (h) => { h.closed = true; await h.client.close().catch(() => {}); }));
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
