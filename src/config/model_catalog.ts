// 模型目录:一个账户"能选哪些模型、各模型什么属性"的唯一来源。
// - 编码套餐官方端点:只列套餐清单(火山/智谱取 models.dev 套餐条目,千帆取端点自己的 /models);
// - 其它(DeepSeek/OpenAI/自定义网关):账户 /models。
// 落盘/切换前的模型级权限确认统一走 validate_key.ts 的 probeModel。
import { DEFAULTS, PLAN_CATALOGS, isPlanEndpoint, normalizeBaseUrl, type Provider, type ReportedModelInfo } from "./profiles.js";
import type { ModelsDevSnapshot } from "./models_dev.js";
import { probeModel, type ValidateResult } from "./validate_key.js";

export type Account = { provider: Provider; baseUrl: string; key: string };
export type Catalog = { source: "account" | "plan"; models: ReportedModelInfo[] };
export type Discovery = Catalog | { source: "invalid" | "unavailable" };

type Item = Record<string, any>;

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

// OpenAI 的 /models 混有语音、图片、向量等专用模型,且不带模态字段,只能按名字排除。
const OPENAI_SPECIALIZED = /^(?:dall-e|(?:chat)?gpt-image|sora|whisper|tts|text-(?:embedding|moderation)|omni-moderation|davinci|babbage|gpt-(?:audio|realtime)|gpt-[\w.-]+-(?:tts|transcribe|audio|realtime))(?:-|$)/i;

/**
 * 编码代理只能用"能输出文本、能调工具、走 chat/completions、未下线"的模型。
 * 只排除服务端明确声明不满足的条目——没声明的字段一律放行,新模型不用等客户端更新。
 * (火山 /models 返回整个方舟平台目录,含视频/图片/向量/退役模型,不过滤会有近 50 条。)
 */
function usableForCoding(item: Item, origin: string): boolean {
  if (typeof item.status === "string" && /retir|deprecat|offline|shut/i.test(item.status)) return false;
  const output = item.output_modalities ?? item.modalities?.output_modalities;
  if (Array.isArray(output) && !output.includes("text")) return false;
  if (item.features?.tools?.function_calling === false) return false;
  const apis = item.api_supported;
  if (apis && typeof apis === "object" && apis["chat/completions"] !== true) return false;
  if (origin === "https://api.openai.com" && OPENAI_SPECIALIZED.test(item.id)) return false;
  return true;
}

function describe(item: Item): ReportedModelInfo {
  const input = item.input_modalities ?? item.modalities?.input_modalities;
  const info: ReportedModelInfo = { id: item.id };
  const contextWindow = positive(item.context_window) ?? positive(item.token_limits?.context_window);
  const maxOutputTokens = positive(item.max_output_tokens) ?? positive(item.token_limits?.max_output_token_length);
  if (contextWindow) info.contextWindow = contextWindow;
  if (maxOutputTokens) info.maxOutputTokens = maxOutputTokens;
  if (Array.isArray(input)) info.vision = input.includes("image");
  return info;
}

const validId = (id: unknown): id is string => typeof id === "string" && !!id.trim() && !/\p{Cc}/u.test(id);

/** 账户 /models:401 → invalid;其它失败 → unavailable。按创建时间新到旧,无日期的保持服务端顺序。 */
export async function fetchAccountCatalog(
  account: Account,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; models: ReportedModelInfo[] } | { ok: false; reason: "invalid" | "unavailable" }> {
  const unavailable = { ok: false, reason: "unavailable" } as const;
  try {
    const url = new URL(`${normalizeBaseUrl(account.baseUrl)}/models`);
    const res = await fetchImpl(url.href, {
      headers: { Authorization: `Bearer ${account.key}` },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (res.status === 401) return { ok: false, reason: "invalid" };
    if (!res.ok) return unavailable;
    const page = (await res.json()) as { data?: unknown } | null;
    if (!Array.isArray(page?.data)) return unavailable;
    const byId = new Map<string, { info: ReportedModelInfo; created: number }>();
    for (const item of page.data as Item[]) {
      if (!validId(item?.id) || !usableForCoding(item, url.origin)) continue;
      const raw = typeof item.created === "number" ? item.created * 1000 : Date.parse(item.created_at);
      const created = Number.isFinite(raw) ? raw : 0;
      const seen = byId.get(item.id);
      if (!seen || created > seen.created) byId.set(item.id, { info: describe(item), created });
    }
    const models = [...byId.values()].sort((a, b) => b.created - a.created).map((entry) => entry.info);
    return { ok: true, models };
  } catch {
    return unavailable;
  }
}

/**
 * /model 列表。套餐端点只给套餐清单——火山的 /models 是整个方舟平台目录,
 * 列出来的平台模型未必在套餐内;models.dev 拿不到时宁可不列(调用方回退为只显示当前模型)。
 */
export async function discoverModels(
  account: Account,
  deps: { fetchImpl?: typeof fetch; modelsDev?: () => Promise<ModelsDevSnapshot | null> } = {},
): Promise<Discovery> {
  const planKey = isPlanEndpoint(account.provider, account.baseUrl) ? PLAN_CATALOGS[account.provider] : undefined;
  if (planKey) {
    const models = (await deps.modelsDev?.().catch(() => null))?.plans[planKey] ?? [];
    return models.length ? { source: "plan", models } : { source: "unavailable" };
  }
  const online = await fetchAccountCatalog(account, deps.fetchImpl);
  if (online.ok) return { source: planKey === null ? "plan" : "account", models: online.models };
  return { source: online.reason };
}

type Prepared = { ok: true; model: string } | Exclude<ValidateResult, { ok: true }>;

/**
 * 新账户的初始模型。
 * - 编码套餐官方端点:直接用渠道默认模型并探针确认——套餐按订阅计费,默认模型是已核实在套餐内的,
 *   而端点的 /models 可能是整个平台目录(火山),排第一的未必在套餐里。
 * - 其它:账户目录可用时,目录里有渠道默认模型就用它,否则用目录首项(目录本身已证明 key 有效);
 *   目录不可用时探针默认模型。
 */
export async function prepareAccount(account: Account, fetchImpl: typeof fetch = fetch): Promise<Prepared> {
  const fallback = DEFAULTS[account.provider].model;
  const probeFallback = async (): Promise<Prepared> => {
    const checked = await probeModel({ ...account, model: fallback }, fetchImpl);
    return checked.ok ? { ok: true, model: fallback } : checked;
  };
  if (isPlanEndpoint(account.provider, account.baseUrl)) return probeFallback();
  const catalog = await fetchAccountCatalog(account, fetchImpl);
  if (!catalog.ok) return catalog.reason === "invalid" ? { ok: false, reason: "invalid" } : probeFallback();
  if (!catalog.models.length) return { ok: false, reason: "no_models" };
  const ids = catalog.models.map((m) => m.id);
  return { ok: true, model: ids.includes(fallback) ? fallback : ids[0]! };
}

/** 只要模型 ID 的场景(自定义网关引导):目录不可用 → [],由调用方回退手动输入。 */
export async function fetchModelIds(account: Account, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const catalog = await fetchAccountCatalog(account, fetchImpl);
  return catalog.ok ? catalog.models.map((m) => m.id) : [];
}

/** UI 层只需要 ID 列表与来源。 */
export type AccountModels = { source: Catalog["source"]; models: string[] };
