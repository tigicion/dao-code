import { parseSSEChunk } from "./sse.js";
import { responsesFetch, usesResponses } from "./responses.js";
import { isOfficialEndpoint, outputLimitFor } from "../config/profiles.js";
import type {
  AssistantMessage,
  StreamChatOptions,
  StreamDelta,
  ToolCall,
  Usage,
} from "./types.js";

// 可重试的 HTTP 状态(过载/网关/限流);429 是否真走这条路径见下方 !res.ok 分支——
// 服务端给了明确 Retry-After(如网关级瞬时限流)才按其指示重试,否则(通常是账号级
// 配额/频率限流,退多久都没用)在那里直接上抛,不进入这里的重试/非流式兜底。
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

// 上下文超限类错误:重试/非流式都救不了,需上层做反应式压缩后重试。导出给 loop 判定。
export function isContextLengthError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /context length|maximum context|too many tokens|reduce the length|context_length_exceeded|prompt is too long|exceeds? the maximum|input is too long/i.test(m);
}

// 判断是否为限流/配额耗尽错误(429,或消息里带 rate limit/quota_exceeded/限流 关键词)。
// 这类错误通常是账号级的(同账号同端点,换模型没用),不该走模型回退或短退避重试——
// 导出给 loop.ts,原样报给用户,由用户决定等待还是自行切换账号。
export function isRateLimitError(e: unknown): boolean {
  const status = (e as { status?: number }).status;
  if (status === 429) return true;
  const m = e instanceof Error ? e.message : String(e);
  return /\b429\b|rate[_ -]?limit|quota_exceeded|限流|请求频率/i.test(m);
}

// 过载/5xx/超时/网络类瞬时故障(client 内部重试与非流式兜底已耗尽后上抛的那一类)。
// 有 HTTP 状态码就只看状态码——避免错误正文里碰巧出现 "512 tokens" 之类数字被误判;
// 没有状态码(网络异常/空闲超时/兜底失败)才看消息。限流单独处理,不算在内。
export function isTransientError(e: unknown): boolean {
  if (isRateLimitError(e)) return false;
  const status = (e as { status?: number }).status;
  if (typeof status === "number") return status >= 500 || RETRYABLE_STATUS.has(status);
  const m = e instanceof Error ? e.message : String(e);
  return /(?:API error|HTTP|status)\s*5\d\d\b|overload|timeout|timed out|超时|连接.*失败|网络|非流式|ECONN|ETIMEDOUT|fetch failed|socket hang up/i.test(m);
}

// 判断是否为凭证/认证类错误(401/403 + 含订阅关键词的 400)——这类错误换模型没用,需换凭证。
// 导出给 loop.ts 的 credential 降级逻辑使用。
export function isCredentialError(e: unknown): boolean {
  const status = (e as { status?: number }).status;
  if (status === 401 || status === 403) return true;
  if (status === 400) {
    const m = e instanceof Error ? e.message : String(e);
    return /invalid.*key|authentication|unauthorized|subscription|CodingPlan|billing|InvalidSubscription/i.test(m);
  }
  return false;
}

// 千帆冒烟测试实测发现:千帆代理层的 usage.prompt_tokens_details.cached_tokens(OpenAI 标准形状)
// 才是真实缓存命中数,DeepSeek 原生的 prompt_cache_hit_tokens/prompt_cache_miss_tokens 这两个扁平
// 字段千帆压根不返回——不是没有缓存(实测同前缀重复调用有 ~96% 命中),是字段名对不上,之前
// DAO 一直把 hit 读成 0。这里做归一化:原生字段缺失但 details.cached_tokens 存在时用后者补齐,
// 不改变已经有原生字段的响应(DeepSeek 直连不受影响)。
function normalizeUsage(raw: Usage): Usage {
  if (raw.prompt_cache_hit_tokens !== undefined) return raw; // 已有原生字段,不覆盖
  const cached = (raw as { prompt_tokens_details?: { cached_tokens?: number } }).prompt_tokens_details?.cached_tokens;
  if (typeof cached !== "number") return raw; // 两种形状都没有,原样返回(hit 由调用方按 undefined→0 处理)
  return { ...raw, prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: Math.max(0, raw.prompt_tokens - cached) };
}

// 拼 API 错误信息时用 provider 名(若已知)或 baseUrl,让用户知道实际发到了哪里。
function apiLabel(opts: { provider?: string; baseUrl: string }): string {
  return opts.provider || opts.baseUrl;
}

function miniMaxAdaptiveExtra(opts: StreamChatOptions): Record<string, unknown> | undefined {
  const direct = isOfficialEndpoint("minimax", opts.baseUrl);
  if (!direct || !["minimax-m3.1-flash", "minimax-m4"].includes(opts.model.toLowerCase())) return opts.extra;
  const extra = { ...(opts.extra ?? {}) };
  const thinking = extra.thinking as { type?: unknown } | undefined;
  delete extra.thinking;
  if (extra.reasoning_effort === "none" || extra.reasoning_effort === "minimal") extra.reasoning_effort = "low";
  else if (thinking?.type === "disabled" && extra.reasoning_effort === undefined) extra.reasoning_effort = "max";
  return extra;
}

export async function* streamChat(
  opts: StreamChatOptions,
): AsyncGenerator<StreamDelta, AssistantMessage> {
  if (!opts.apiKey) throw new Error("请先用 /account 添加 API key。");
  const useResponses = usesResponses(opts.baseUrl, opts.model);
  const fetchImpl = useResponses ? responsesFetch(opts.fetchImpl ?? fetch) : opts.fetchImpl ?? fetch;
  // DeepSeek 官方文档(api-docs.deepseek.com/guides/thinking_mode):两个 user 消息之间,
  // 若这一轮 assistant 发起过工具调用,思维链必须在后续所有请求里原样带回去(reasoning_content
  // 字段);没发起工具调用的轮次则不需要、也不应该带(原生 API 甚至会 400)。2026-07-24 用真实
  // 火山方舟(ARK)网关做过对照实验:两种做法都不报错(ARK 比原生 API 宽松),但带上时
  // prompt_tokens 确实按思维链长度真实增长——说明 ARK 会读这个字段喂给模型,不是静默丢弃。
  const wireMessages = opts.messages.map((m) => {
    if (m.role === "assistant") {
      // 火山方舟(ARK)等网关对 assistant 消息的 content 字段要求非 null——纯工具调用回合
      // 的 content: null(OpenAI 规范允许)发给这类网关会返回空响应或 400。DeepSeek 原生 API
      // 接受 null,空字符串 "" 对两者都合法,统一转成 ""。
      const content = m.content ?? "";
      if (m.reasoningContent) {
        return m.tool_calls
          ? { role: m.role, content, tool_calls: m.tool_calls, reasoning_content: m.reasoningContent, ...(useResponses && m.responseItems ? { responseItems: m.responseItems } : {}) }
          : { role: m.role, content };
      }
      const { responseItems, ...rest } = m;
      return { ...rest, content, ...(useResponses && responseItems ? { responseItems } : {}) };
    }
    if (m.role === "tool" && m.imageData) {
      // imageData 是内部字段(图片已通过单独的 user message 注入),不发给 API
      return { role: m.role, tool_call_id: m.tool_call_id, content: m.content };
    }
    return m;
  });
  // 显式给输出长度上限,不留给各家 API 的隐式默认值——实测撞见过:不设这个字段时,
  // 火山方舟(glm-5.2)悄悄用了 4096 的默认上限,模型想一次性写几千字的大文件时,
  // JSON 参数生成到一半就被截断(finish_reason=length),截断的 tool_call 解析不出来,
  // 还会被原样存进历史,下一轮把这条坏消息重发给 API 时直接 400 崩掉(千帆/ARK 对
  // tool_calls[].function.arguments 的 JSON 合法性校验比 DeepSeek 严格)。给一个远高于
  // 常见隐式默认值的显式上限,从源头上让这类大段单次输出不那么容易被截断。
  // 128000 起步(2026-08-01 由 64000 再上调一档——真实撞见:adaptive-rejection-sampler
  // flash 模型复测,第一轮纯文字推导直接吐满 64000 上限才被截断,没留下任何工具调用,
  // 说明 64000 对"高频撞见需要大段代数推导/长脚本"的任务仍不够宽松;配合 loop.ts 把空响应
  // 重试档同步上调到 256000,保持重试档相对基线的翻倍余量不塌缩)、可用 DAO_MAX_OUTPUT_TOKENS
  // 覆盖;调用方也可用 opts.maxTokens 单次覆盖(如权限分类器这类只需要几个字的场景,虽然不设
  // 也无妨——上限只是天花板,不影响实际生成量)。
  const maxTokens = outputLimitFor(opts.model, opts.maxTokens ?? (Number(process.env.DAO_MAX_OUTPUT_TOKENS) || 128000));
  // OpenAI 的推理层模型(o1 系列、gpt-5 等)把 max_tokens 参数换成了 max_completion_tokens,
  // 传旧字段名会直接 400;其余(DeepSeek/火山方舟/千帆等 OpenAI-legacy 兼容网关)仍用 max_tokens。
  const maxTokensField = /^(gpt-[56]|o1|o3|o4)/i.test(opts.model) ? "max_completion_tokens" : "max_tokens";
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: wireMessages,
    stream: true,
    // 流式下要拿 usage(含 cache 命中/未命中)必须显式开启,usage 在 [DONE] 前最后一个 chunk。
    stream_options: { include_usage: true },
    [maxTokensField]: maxTokens,
    ...(opts.tools ? { tools: opts.tools } : {}),
    ...(opts.parallelToolCalls !== undefined
      ? { parallel_tool_calls: opts.parallelToolCalls }
      : {}),
    ...miniMaxAdaptiveExtra(opts),
  };

  // 空闲看门狗:连接挂起/模型停滞导致长时间收不到任何数据时,自动中断本次流并抛清晰错误。
  // 默认 240s(原 120s 余量太小):实测撞见过(20260717-143212-b8wt 复现)单次生成一个
  // 4~5 万字符的大文件真实耗时 ~125s——不是网络抖动,是这类重负载任务本身就逼近旧阈值,
  // 只要某一次数据块间隔恰好越过 120s 就会被误判成"卡死"。240s 给这类任务翻倍余量,
  // 真正卡死的连接(间隔以分钟计)依然会被正常捕获,只是发现得稍慢一点。
  const idleMs = opts.idleTimeoutMs ?? (Number(process.env.DAO_STREAM_IDLE_MS) || 240000);
  const idleErrMsg = `模型流空闲超时(${Math.round(idleMs / 1000)}s 未收到数据),已停止本回合`;
  const maxRetries = opts.maxRetries ?? 2;
  const retryDelayMs = opts.retryDelayMs ?? 600;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // abort(ESC/超时)判定:中断后 reader.read() reject AbortError——不上抛,优雅返回已累积部分。
  const isAbort = (e: unknown): boolean =>
    opts.signal?.aborted === true ||
    (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError"));
  // 可重试的网络瞬断(连接被关、重置、DNS 抖动等)或可重试 HTTP 状态:产出内容前遇到则自动重试。
  const isRetryable = (e: unknown): boolean => {
    if ((e as { retryableStatus?: boolean })?.retryableStatus === true) return true;
    const m = e instanceof Error ? `${e.name} ${e.message}` : String(e);
    return /socket|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|closed unexpectedly|fetch failed|terminated|ENOTFOUND|EAI_AGAIN|network/i.test(m);
  };

  // 非流式兜底:流式彻底失败且尚无产出时,改用一次性请求把这一回合跑完(长任务不因流式不稳而中断)。
  async function nonStreamingFallback(): Promise<AssistantMessage> {
    const nsBody: Record<string, unknown> = { ...body, stream: false };
    delete nsBody.stream_options;
    // 兜底也要有超时,否则停滞连接会让 res.json() 永久挂起。
    const fbTimeout = AbortSignal.timeout(idleMs);
    const fbSignal = opts.signal ? AbortSignal.any([opts.signal, fbTimeout]) : fbTimeout;
    const res = await fetchImpl(`${opts.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify(nsBody),
      signal: fbSignal,
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw Object.assign(new Error(`API error ${res.status} from ${apiLabel(opts)}: ${t}`), { status: res.status });
    }
    const data: any = await res.json();
    if (data?.usage) opts.onUsage?.(normalizeUsage(data.usage as Usage));
    if (typeof data?.choices?.[0]?.finish_reason === "string") opts.onFinishReason?.(data.choices[0].finish_reason);
    const msg = data?.choices?.[0]?.message ?? {};
    const tc: ToolCall[] = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.filter((t: any) => t?.function?.name).map((t: any) => ({ id: t.id ?? "", type: "function" as const, function: { name: t.function.name, arguments: t.function.arguments ?? "" } }))
      : [];
    return {
      role: "assistant",
      content: typeof msg.content === "string" && msg.content ? msg.content : null,
      ...(tc.length ? { tool_calls: tc } : {}),
      ...(typeof msg.reasoning_content === "string" && msg.reasoning_content ? { reasoningContent: msg.reasoning_content } : {}),
      ...(msg.responseItems?.length ? { responseItems: msg.responseItems } : {}),
    };
  }

  // 续写一次(非流式):把已产出内容作为 assistant 消息回灌 + 让模型直接接着写,返回新增文本与其 finish_reason。
  async function continueOutput(soFar: string): Promise<{ text: string; finish?: string }> {
    const contBody: Record<string, unknown> = {
      ...body, stream: false,
      messages: [...wireMessages, { role: "assistant", content: soFar }, { role: "user", content: "继续输出剩余内容,直接接着上次结尾写,不要重复已经说过的部分,也不要寒暄。" }],
    };
    delete contBody.stream_options;
    const t = AbortSignal.timeout(idleMs);
    const sig = opts.signal ? AbortSignal.any([opts.signal, t]) : t;
    const res = await fetchImpl(`${opts.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify(contBody),
      signal: sig,
    });
    if (!res.ok) return { text: "" };
    const data: any = await res.json();
    if (data?.usage) opts.onUsage?.(normalizeUsage(data.usage as Usage));
    const c = data?.choices?.[0];
    if (typeof c?.finish_reason === "string") opts.onFinishReason?.(c.finish_reason);
    return { text: typeof c?.message?.content === "string" ? c.message.content : "", finish: typeof c?.finish_reason === "string" ? c.finish_reason : undefined };
  }

  // 累积状态(每次尝试前重置——仅在尚未产出任何 delta 时才会重试)。
  let content = "";
  let reasoning = ""; // 思维链累积,只落盘用(见 wireMessages),不影响请求/重试逻辑
  let responseItems: Record<string, unknown>[] = [];
  let finishReason: string | undefined; // length=输出被截断(触发续写恢复)
  const toolAcc: { id: string; name: string; args: string }[] = [];
  const announced = new Set<number>();

  // 处理单个 SSE payload,产出渲染 delta(并更新累积状态)。
  function processPayload(payload: string): StreamDelta[] {
    if (payload === "[DONE]" || payload === "") return [];
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return []; // 半个 JSON 不该出现(已按 \n\n 切),保险跳过
    }
    // SSE 流内 error 事件(如 brpc 网关 E2004 max_concurrency 过载):服务端在 200 响应的流里
    // 直接返回 {"error":{"code":"E2004","message":"..."}},没有 choices/delta。旧逻辑只看
    // choices[0].delta、不识别 error 字段,静默跳过 → 流式"成功"结束但无产出 → loop.ts 当成
    // 空响应 → 重试一次还是 E2004 → "连续两次空响应,结束本轮"。这里识别后抛出可重试错误,
    // 让下面的流式重试逻辑(指数退避)处理。
    if (parsed?.error) {
      const errMsg = typeof parsed.error === "string"
        ? parsed.error
        : `${parsed.error.code ?? "unknown"}: ${parsed.error.message ?? ""}`;
      throw Object.assign(new Error(`SSE error from ${apiLabel(opts)}: ${errMsg}`), { retryableStatus: true });
    }
    // usage chunk(choices 常为空)在 [DONE] 前到达——先抓它再判 delta。
    if (parsed?.usage) opts.onUsage?.(normalizeUsage(parsed.usage as Usage));
    if (Array.isArray(parsed?.response_items)) responseItems = parsed.response_items;
    const fr = parsed?.choices?.[0]?.finish_reason;
    if (typeof fr === "string") {
      finishReason = fr; // 截断检测
      opts.onFinishReason?.(fr);
    }
    const delta = parsed?.choices?.[0]?.delta;
    if (!delta) return [];
    const out: StreamDelta[] = [];
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      out.push({ kind: "reasoning", text: delta.reasoning_content });
    }
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      out.push({ kind: "content", text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const frag of delta.tool_calls) {
        const idx: number = typeof frag.index === "number" ? frag.index : 0;
        let acc = toolAcc[idx];
        if (!acc) {
          acc = { id: "", name: "", args: "" };
          toolAcc[idx] = acc;
        }
        // 只在非空时覆盖:部分模型(实测 deepseek-v4-flash)在续传分片里显式带 "id":""(而非直接省略该字段),
        // 若不加判空会用空串冲掉首个分片已捕获的真实 id,导致同批并行 tool_call 的 id 全部塌缩成 ""。
        if (typeof frag.id === "string" && frag.id) acc.id = frag.id;
        if (frag.function) {
          if (typeof frag.function.name === "string") acc.name += frag.function.name;
          if (typeof frag.function.arguments === "string") acc.args += frag.function.arguments;
        }
        if (acc.name && !announced.has(idx)) {
          announced.add(idx);
          out.push({ kind: "tool_call", index: idx, name: acc.name });
        }
      }
    }
    return out;
  }

  let yieldedAny = false; // 是否已产出过 delta(产出后不再重试,避免重复内容)
  for (let attempt = 0; ; attempt++) {
    // 每次尝试独立的看门狗 + 累积状态(重试 = 从头重来)。
    content = "";
    reasoning = "";
    responseItems = [];
    finishReason = undefined;
    toolAcc.length = 0;
    announced.clear();
    const watchdog = new AbortController();
    let idledOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { idledOut = true; watchdog.abort(); }, idleMs);
    };
    const fetchSignal = opts.signal ? AbortSignal.any([opts.signal, watchdog.signal]) : watchdog.signal;
    let buffer = "";
    try {
      armIdle(); // 连接/首字节阶段也纳入看门狗
      const res = await fetchImpl(`${opts.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify(body),
        signal: fetchSignal,
      });
      if (!res.ok) {
        clearTimeout(idleTimer);
        const text = await res.text().catch(() => "");
        const e = Object.assign(new Error(`API error ${res.status} from ${apiLabel(opts)}: ${text}`), { status: res.status }) as Error & { retryableStatus?: boolean; status?: number; retryAfterMs?: number };
        // Retry-After honoring:429/503 时服务端给的等待时长优先于指数退避(秒数;HTTP-date 容错跳过)。
        const ra = res.headers.get("retry-after");
        if (ra) { const s = Number(ra); if (Number.isFinite(s) && s >= 0) e.retryAfterMs = Math.min(s * 1000, 120_000); }
        // 429 且没给 Retry-After:多半是账号级配额/频率限流(如千帆 Token Plan 限流),退多久都没用——
        // 不设 retryableStatus,不进入下面的重试/非流式兜底,直接上抛给 loop.ts 走"限流:等待或换账号"
        // 的用户决策路径(isRateLimitError)。429 且给了 Retry-After(网关/CDN 级瞬时限流)才按其指示
        // 走正常重试路径。
        if (res.status === 429 && e.retryAfterMs === undefined) throw e;
        if (RETRYABLE_STATUS.has(res.status)) e.retryableStatus = true; // 过载/限流/网关 → 可重试 + 兜底
        throw e; // 其余(400 含上下文超限/401/403)致命:原样上抛,交给上层
      }
      if (!res.body) throw new Error("DeepSeek API returned an empty body");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { payloads, rest } = parseSSEChunk(buffer);
        buffer = rest;
        // 看门狗只在真正解析出内容时重置(不是任何原始字节到达就重置)——如果服务端/代理在
        // 生成卡住时仍周期性发送 keep-alive 字节(空行、SSE 注释、chunked 分帧)但从不产出真实
        // delta,旧写法(收到数据就重置)会让这类"连接技术上活着、但没有真实进展"的卡死永远
        // 不触发 120s 空闲超时——真实怀疑撞见过(terminal-bench mailman 任务,工具调用成功
        // 返回后约1380秒完全无输出,既没触发空响应重试也没触发idle超时,机制当时没查清)。
        let sawDelta = false;
        for (const payload of payloads) for (const d of processPayload(payload)) { yieldedAny = true; sawDelta = true; yield d; }
        if (sawDelta) armIdle(); // 只有真实产出才算"活着",纯字节到达不算
      }
      // 流末 flush:处理未以 \n\n 收尾的最后一个事件。
      buffer += decoder.decode();
      if (buffer.trim()) {
        const { payloads } = parseSSEChunk(buffer.endsWith("\n\n") ? buffer : buffer + "\n\n");
        for (const payload of payloads) for (const d of processPayload(payload)) { yieldedAny = true; yield d; }
      }
      clearTimeout(idleTimer);
      break; // 成功
    } catch (err) {
      clearTimeout(idleTimer);
      if (isAbort(err) && !idledOut) break; // ESC/用户取消:优雅返回已累积部分
      // 上下文超限是致命且可救(上层压缩后重试):立即上抛,不重试/不兜底。
      if (isContextLengthError(err)) throw err;
      // 背景查询(子代理/后台任务)遇 529 过载:立即上抛、不重试/不兜底,防 N 个并行子代理重试放大级联。
      if (opts.background && (err as { status?: number }).status === 529) throw err;
      if (idledOut && yieldedAny) throw new Error(idleErrMsg); // 停滞但已产出部分:清晰报错(保持原契约,避免半截工具调用)
      const recoverable = idledOut || isRetryable(err); // idle 停滞 / 瞬断 / 过载状态
      if (recoverable && yieldedAny) break; // 已产出内容的中途断开 → 返回部分(不重试,避免重复)
      if (recoverable) {
        // 尚无产出:先退避重试流式(Retry-After 优先,否则指数退避+jitter);重试耗尽 → 非流式兜底一次。
        if (attempt < maxRetries) {
          const ra = (err as { retryAfterMs?: number }).retryAfterMs;
          await sleep(ra !== undefined ? ra : retryDelayMs * (attempt + 1) + Math.floor(Math.random() * 250));
          continue;
        }
        try {
          const msg = await nonStreamingFallback();
          if (typeof msg.content === "string" && msg.content) yield { kind: "content", text: msg.content };
          if (msg.tool_calls) {
            for (let i = 0; i < msg.tool_calls.length; i++) {
              const tc = msg.tool_calls[i]!;
              if (tc.function.name) yield { kind: "tool_call", index: i, name: tc.function.name };
            }
          }
          return msg;
        } catch (e2) {
          if (isContextLengthError(e2)) throw e2; // 兜底时撞上下文超限 → 交给上层压缩
          // 保留 status(如兜底时也撞了 429):loop.ts 的 isRateLimitError 优先看 status,
          // 不必只靠正则扒这句拼接消息里的原始错误文本。
          const status = (e2 as { status?: number }).status;
          throw Object.assign(
            new Error(idledOut ? idleErrMsg : `连接 ${apiLabel(opts)} 失败(流式重试 ${maxRetries} 次 + 非流式兜底均失败:${(e2 as Error).message})`),
            status !== undefined ? { status } : {},
          );
        }
      }
      throw err; // 非可重试错误(致命),原样上抛
    }
  }

  const tool_calls: ToolCall[] = toolAcc
    .filter((a) => a && a.name)
    .map((a) => ({
      id: a.id,
      type: "function" as const,
      function: { name: a.name, arguments: a.args },
    }));

  // max_output_tokens 续写恢复:输出被 max_tokens 截断(finish_reason=length)、且是纯文本(无工具调用)、
  // 非首问 → 注入"继续"补完剩余,拼接成完整回答(参考 多轮续写)。最多 DAO_MAX_CONTINUE 次。
  const maxContinue = Number(process.env.DAO_MAX_CONTINUE) || 3;
  let conts = 0;
  while (finishReason === "length" && tool_calls.length === 0 && content && conts < maxContinue && !opts.signal?.aborted) {
    conts++;
    let more: { text: string; finish?: string };
    try {
      more = await continueOutput(content);
    } catch { break; } // 续写失败:返回已有部分,不让恢复反过来搞崩
    if (!more.text) break;
    yield { kind: "content", text: more.text }; // 续写部分也实时显示
    content += more.text;
    finishReason = more.finish;
  }

  // 推理耗尽预算:content 从未产出(above 续写循环靠 `&& content` 判断,天然跳过这种情况),
  // 但确实是被 max_tokens 截断(而非模型主动给出空回答)——不是一般的空响应,通知上层。
  if (finishReason === "length" && !content && tool_calls.length === 0) opts.onEmptyTruncation?.();

  const message: AssistantMessage = {
    role: "assistant",
    content: content || null,
    ...(tool_calls.length ? { tool_calls } : {}),
    ...(reasoning ? { reasoningContent: reasoning } : {}),
    ...(responseItems.length ? { responseItems } : {}),
  };
  return message;
}
