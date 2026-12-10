import type { ApiTool } from "../client/types.js";
import type { ZodTypeAny } from "zod";
import { toJsonSchema } from "./schema.js";
import type { Tool, ToolContext, ToolDispatcher } from "./types.js";
import type { Lang } from "../i18n/i18n.js";
import { msg } from "./lang.js";

// 半截 JSON 抢救:真实撞见过(20260717-143212-b8wt)单次输出预算不够,模型试图一次性生成
// 超大内容(如整篇文档塞进 Write 的 content 字段)被硬截断——原来只报一句"invalid JSON
// arguments",模型看不出截断在哪、截了多少,只会原地重试同一个必然还是太大的调用。
// 这里做最小化的"尽量往回补全":扫描字符流,跟踪是否在字符串内(正确处理转义)及未闭合的
// {}/[] 层级,截断多半发生在某个字符串值中途——补一个闭合引号 + 按层级倒序补齐括号,再重新解析。
// 只用于诊断/报错文案,不代表拿这份不完整数据去真的执行工具(内容不完整,写入不安全)。
function tryRepairTruncatedJson(raw: string): Record<string, unknown> | undefined {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const c of raw) {
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === "{" || c === "[") stack.push(c);
    else if (c === "}" || c === "]") stack.pop();
  }
  let repaired = raw;
  if (inString) repaired += '"';
  for (let i = stack.length - 1; i >= 0; i--) repaired += stack[i] === "{" ? "}" : "]";
  try {
    const parsed = JSON.parse(repaired);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// 把抢救出的半截参数拼成给模型看的诊断文案:字符串字段报长度 + 结尾预览,方便判断截在哪。
function describeTruncatedArgs(partial: Record<string, unknown>): string {
  return Object.entries(partial)
    .map(([k, v]) => {
      if (typeof v !== "string") return `${k}=${JSON.stringify(v)}`;
      const tail = v.length > 60 ? `…${v.slice(-60)}` : v;
      return `${k}(${v.length} 字符,结尾"${tail}")`;
    })
    .join("; ");
}

// 从 zod schema 提取字段清单(名/类型/是否必填/描述),用于 ZodError 翻译时告诉模型"这个工具接受哪些参数"。
// 走 zodToJsonSchema 而非手翻 _def,保证和发给模型的 function calling parameters 一致。
function describeToolParams(schema: ZodTypeAny): string {
  const js = toJsonSchema(schema);
  const props = (js.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((js.required ?? []) as string[]);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    const req = required.has(k) ? "必填" : "可选";
    const type = v.enum ? `enum(${(v.enum as unknown[]).join("|")})` : (v.type as string ?? "any");
    const desc = v.description ? `, ${v.description as string}` : "";
    parts.push(`${k}(${type}, ${req}${desc})`);
  }
  return parts.length ? parts.join("; ") : "(无参数)";
}

// 把 ZodError 翻译成对模型更友好的提示。原始 ZodError.message 是一段 JSON 数组,模型能解析但不够直白——
// 真实撞见(20260916-154427-ebx2):模型把 Glob 的 `glob` 参数写成了 `pattern`(和 Grep 记串),zod 报
// "invalid_type / expected string / received undefined / path [glob] / Required",模型看到后虽然能纠正,
// 但如果提示里直接点出"你传了 pattern,但 Glob 需要 glob",纠正会更快、更少重试。
// 只处理最常见的 invalid_type(缺字段/类型错)和 unrecognized_keys(多余字段),其余回退原始 message。
function formatZodError(name: string, schema: ZodTypeAny, rawArgs: string, err: unknown): string {
  const issues = (err as { issues?: unknown[] }).issues;
  if (!Array.isArray(issues) || issues.length === 0) return (err as Error).message;

  const passedKeys = (() => { try { return Object.keys(JSON.parse(rawArgs) as object); } catch { return []; } })();
  const paramList = describeToolParams(schema);

  // 当工具只有一个必填字段且模型漏传时,附一个最小调用示例——比参数列表更直接,模型纠正更快。
  // 真实撞见:Grep 缺 pattern、Glob 缺 glob、Read 缺 path,模型反复重试同一错误调用。
  const requiredFields = ((toJsonSchema(schema).required ?? []) as string[]);
  const missingFields = issues
    .filter((i) => (i as { code?: string; received?: string }).code === "invalid_type" && (i as { received?: string }).received === "undefined")
    .map((i) => ((i as { path?: (string | number)[] }).path ?? []).join("."))
    .filter(Boolean);
  const minCallHint = (missingFields.length > 0 && requiredFields.length === 1)
    ? ` 最小调用示例:${name}({"${requiredFields[0]}": "<值>"})`
    : "";

  const lines: string[] = [];
  for (const issue of issues) {
    const iss = issue as { code?: string; path?: (string | number)[]; expected?: string; received?: string; keys?: string[]; message?: string };
    const field = iss.path?.length ? iss.path.join(".") : "(root)";
    if (iss.code === "invalid_type" && iss.received === "undefined") {
      // 缺必填字段:最可能是参数名写错(传了 X 但工具要 Y)或漏传
      const hint = passedKeys.length > 0
        ? `你传了 [${passedKeys.join(", ")}],但 ${name} 不含名为「${field}」的字段——参数名可能写错了(比如把别的工具的参数名用到了这里)。`
        : `${name} 需要参数「${field}」,但你没传任何参数。`;
      lines.push(`${name} 缺少必填参数「${field}」(${iss.expected})。${hint} ${name} 接受的参数:${paramList}${minCallHint}`);
    } else if (iss.code === "invalid_type") {
      lines.push(`${name} 参数「${field}」需要 ${iss.expected},收到 ${iss.received}。${name} 接受的参数:${paramList}`);
    } else if (iss.code === "unrecognized_keys") {
      lines.push(`${name} 不接受参数 [${(iss.keys ?? []).join(", ")}]——这些字段不在它的 schema 里。${name} 接受的参数:${paramList}`);
    } else {
      // 其他类型(enum 值非法、数值越界等)回退原始 message
      lines.push(`${name} 参数「${field}」校验失败:${iss.message ?? (err as Error).message}`);
    }
  }
  return lines.join("\n");
}

export class ToolRegistry implements ToolDispatcher {
  // Map 保留插入顺序 → toApiTools 输出稳定,利于前缀 cache。
  private tools = new Map<string, Tool>();
  // MCP 工具默认不进每轮发给模型的 tools 数组(避免连了很多 server 时,每轮都为一堆可能用不到的
  // 工具付 token;更关键的是内置工具集合永远保持不变,前缀缓存不受 MCP 工具数量影响)。
  // 通过 ToolSearch 命中后加入此集合,从下一轮起才会出现在 tools 里——这一步本身会让 tools 数组变化
  // 一次(不可避免,调用新工具前模型必须先在某一轮看到它的 schema),但只在真正用到某个 MCP 工具时才发生,
  // 不是每轮都发全部。
  private activatedMcp = new Set<string>();

  // MCP 工具注册时自动激活的数量上限:前 N 个 MCP 工具在【注册那一刻】直接进 activatedMcp
  // (模型立即可见,省一次 ToolSearch 往返);超过后新工具默认隐藏,需要 ToolSearch 激活。
  // 这是一次性判断,不会因为后面又连了更多 MCP 工具就把已经激活的前 N 个撤销——旧版按
  // "当前 MCP 工具总数 <= 阈值"每轮重新判定是否内联,工具数一旦跨过阈值,已经内联、模型正在用的
  // 工具会在下一轮集体从工具列表里消失。改成按注册顺序一次性判定后,只影响新连接的工具,不会
  // 让已经可见的工具中途蒸发。
  private static readonly MCP_AUTO_ACTIVATE_LIMIT = 5;

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
    if (tool.name.startsWith("mcp__") && this.activatedMcp.size < ToolRegistry.MCP_AUTO_ACTIVATE_LIMIT) {
      this.activatedMcp.add(tool.name);
    }
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  // mcp__ 前缀之外的工具永远可见;mcp__ 工具只有被 ToolSearch 命中激活后才可见。
  isMcpVisible(name: string): boolean {
    return !name.startsWith("mcp__") || this.activatedMcp.has(name);
  }

  // 按名/描述关键词(不分大小写、子串)搜 MCP 工具,命中的立即激活(下一轮起可见),
  // 返回给模型的确认文本(名字+描述,供其确认要调用哪个)。
  searchAndActivateMcp(query: string): string {
    const q = query.trim().toLowerCase();
    if (!q) return "请提供搜索关键词。";
    const hits: Tool[] = [];
    for (const t of this.tools.values()) {
      if (!t.name.startsWith("mcp__")) continue;
      if (t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) hits.push(t);
    }
    if (hits.length === 0) return `没有 MCP 工具匹配「${query}」。`;
    for (const t of hits) this.activatedMcp.add(t.name);
    return hits.map((t) => `${t.name}: ${t.description}`).join("\n") +
      `\n\n(以上 ${hits.length} 个工具已激活,从下一次工具调用起可直接调用它们。)`;
  }

  // 按前缀批量移除工具(MCP server toggle off/reconnect 时用):移除所有以 prefix 开头的工具,
  // 并清除 activatedMcp 中对应条目。返回被移除的工具名列表。
  unregisterByPrefix(prefix: string): string[] {
    const removed: string[] = [];
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) {
        this.tools.delete(name);
        this.activatedMcp.delete(name);
        removed.push(name);
      }
    }
    return removed;
  }

  // 统计当前注册的 MCP 工具数(mcp__ 前缀)。
  countMcpTools(): number {
    let n = 0;
    for (const name of this.tools.keys()) if (name.startsWith("mcp__")) n++;
    return n;
  }

  // 统计以指定前缀开头的工具数(按 server 统计用)。
  countByPrefix(prefix: string): number {
    let n = 0;
    for (const name of this.tools.keys()) if (name.startsWith(prefix)) n++;
    return n;
  }

  // 按工具名白名单建子集(自定义 agent 类型的 tools 限制用);保持插入顺序。
  subset(names: Set<string>): ToolRegistry {
    const r = new ToolRegistry();
    for (const [n, t] of this.tools) if (names.has(n)) r.register(t);
    return r;
  }

  // 按排除名建子集(自定义 agent 的 "*, !tool" 排除式用);保持插入顺序。
  subsetExcluding(names: Set<string>): ToolRegistry {
    const r = new ToolRegistry();
    for (const [n, t] of this.tools) if (!names.has(n)) r.register(t);
    return r;
  }

  // 按 predicate 过滤后转成发给模型的函数定义;Map 保留插入顺序,输出稳定利于前缀缓存。
  toApiTools(predicate?: (tool: Tool) => boolean, lang?: Lang): ApiTool[] {
    return [...this.tools.values()]
      .filter((t) => (predicate ? predicate(t) : true))
      .map((t) => ({
        type: "function" as const,
        function: {
          name: t.name,
          description: t.prompt ? t.prompt({ lang: lang === "en" ? "en" : "zh" })
            : (lang === "en" && t.descriptionEn ? t.descriptionEn : t.description),
          parameters: t.apiParameters ?? toJsonSchema(t.schema),
        },
      }));
  }

  // 每轮真正发给模型的 tools 数组:内置工具 + 已激活的 MCP 工具。
  visibleApiTools(lang?: Lang): ApiTool[] {
    return this.toApiTools((t) => this.isMcpVisible(t.name), lang);
  }

  async dispatch(name: string, rawArgs: string, ctx: ToolContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`unknown tool: ${name}`);

    let json: unknown;
    try {
      json = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      const partial = tryRepairTruncatedJson(rawArgs);
      if (partial) {
        throw new Error(
          `invalid JSON arguments for ${name}(输出在生成过程中被截断,未执行——已生成到:${describeTruncatedArgs(partial)}。` +
          `这次内容太长,把它拆成更小的几次调用:比如先用 Write 写一部分,再用 Edit 续写剩余内容,不要试图一次性重新生成同样长度的内容。)`,
        );
      }
      throw new Error(`invalid JSON arguments for ${name}`);
    }

    const ignored = ignoredExtraKeys(tool.schema, json);
    let args: unknown;
    try {
      args = tool.schema.parse(json); // 非法参数抛 ZodError(多余字段由 zod 默认丢弃)
    } catch (e) {
      // 非 ZodError(不该发生但兜底)或 ZodError 但 issues 为空:原样抛
      const issues = (e as { issues?: unknown[] }).issues;
      if (!Array.isArray(issues) || issues.length === 0) throw e;
      throw new Error(formatZodError(name, tool.schema, rawArgs, e));
    }
    const out = await tool.handler(args, ctx);
    if (ignored.length === 0) return out;
    return out + msg(
      `\n(已忽略 ${name} 不支持的参数 ${ignored.join(", ")},结果未按它们处理)`,
      `\n(Ignored parameters ${name} does not support: ${ignored.join(", ")}; the result does not reflect them)`,
    );
  }
}

// 模型多传、schema 里没有的参数(宽进,同 hermes/pi/dsh):空值(""/null)视为没传,不提示;
// 有值的照常丢弃执行,但返回给调用方以便在结果末尾告知模型,免得它以为参数生效了。
function ignoredExtraKeys(schema: ZodTypeAny, json: unknown): string[] {
  const shape = (schema as { shape?: Record<string, unknown> }).shape;
  if (!shape || !json || typeof json !== "object" || Array.isArray(json)) return [];
  return Object.entries(json as Record<string, unknown>)
    .filter(([k, v]) => !(k in shape) && v !== "" && v !== null && v !== undefined)
    .map(([k]) => k);
}
