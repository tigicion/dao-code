import type { Provider } from "./profiles.js";
import { DEFAULTS } from "./profiles.js";
import { responsesFetch, usesResponses } from "../client/responses.js";

// 落盘前轻量校验凭证:打 provider 的 /models(最便宜的鉴权请求),确认 key 有效。
// 对标 opencode wizard 的 "runs a model check";避免存了错 key 要到首条消息才炸。
export type ValidateResult =
  | { ok: true }
  | { ok: false; reason: "invalid" } // 401/403:key 无效
  | { ok: false; reason: "no_models" } // 目录可访问，但账户没有可选模型
  | { ok: false; reason: "unreachable" } // 网络不通
  | { ok: false; reason: "http"; status: number }; // 其它非 2xx

export async function validateCredential(
  cred: { baseUrl: string; key: string; provider?: Provider; model?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ValidateResult> {
  let res: Response;
  try {
    const request: RequestInit = { signal: AbortSignal.timeout(10_000), redirect: "error" };
    const baseUrl = cred.baseUrl.replace(/\/+$/, "");
    // 给了具体 model(自定义网关选完模型后)或 coding/token-plan 路径(无 /models):都用一发最小 chat
    // 探针判鉴权(max_tokens:1)。自定义网关尤其需要按选中 model 探针——网关 /models 是全量列表,
    // 不代表该 token 都授权了(京东网关未授权模型返回 4012),只有真打一发才能确认这个 model 能跑。
    if (cred.model || cred.provider === "volcengine" || cred.provider === "qianfan" || cred.provider === "zhipu") {
      // 探针模型:给了 model 用 model;否则用该 provider 的默认模型——zhipu coding 端点没有
      // deepseek 系模型,沿用写死的 deepseek-v4-flash 会把有效 key 误判成失败。
      const probeModel = cred.model ?? (cred.provider ? DEFAULTS[cred.provider].model : "deepseek-flash");
      const useResponses = usesResponses(cred.baseUrl, probeModel);
      const probeFetch = useResponses ? responsesFetch(fetchImpl) : fetchImpl;
      res = await probeFetch(`${baseUrl}/chat/completions`, {
        ...request,
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ model: probeModel, messages: [{ role: "user", content: "1" }], max_tokens: useResponses ? 16 : 1 }),
      });
    } else {
      res = await fetchImpl(`${baseUrl}/models`, {
        ...request,
        headers: { Authorization: `Bearer ${cred.key}` },
      });
    }
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (res.ok) return { ok: true };
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "invalid" };
  return { ok: false, reason: "http", status: res.status };
}

export type ModelCatalogResult =
  | { ok: true; models: string[] }
  | { ok: false; reason: "invalid" | "unavailable" };

// OpenAI 的 /models 也列出语音、图片、向量等专用接口的模型。只排除已知专用系列，
// 让新发布的对话模型无需更新客户端就能出现在选择器里。自定义网关使用自己的命名。
const OPENAI_SPECIALIZED = /^(?:dall-e|(?:chat)?gpt-image|sora|whisper|tts|text-(?:embedding|moderation)|omni-moderation|davinci|babbage|gpt-(?:audio|realtime)|gpt-[\w.-]+-(?:tts|transcribe|audio|realtime))(?:-|$)/i;

export async function fetchModelCatalog(
  cred: { baseUrl: string; key: string; provider?: Provider },
  fetchImpl: typeof fetch = fetch,
): Promise<ModelCatalogResult> {
  const unavailable = { ok: false, reason: "unavailable" } as const;
  try {
    const url = new URL(cred.baseUrl);
    const basePath = url.pathname.replace(/\/+$/, "");
    const nativeAnthropic = cred.provider === "anthropic" && url.origin === "https://api.anthropic.com";
    url.pathname = nativeAnthropic && !basePath ? "/v1/models" : `${basePath}/models`;
    const headers: Record<string, string> = nativeAnthropic
      ? { "x-api-key": cred.key, "anthropic-version": "2026-10-21" }
      : { Authorization: `Bearer ${cred.key}` };

    const signal = AbortSignal.timeout(5000);
    const cursors = new Set<string>();
    const dates = new Map<string, number>();
    for (;;) {
      const res = await fetchImpl(url.href, { headers, signal, redirect: "error" });
      if (res.status === 401) return { ok: false, reason: "invalid" };
      if (!res.ok) return unavailable;
      const page = await res.json() as { data?: unknown; has_more?: boolean; last_id?: string } | null;
      if (!Array.isArray(page?.data)) return unavailable;
      for (const item of page.data) {
        const id = item?.id;
        if (typeof id !== "string" || !id.trim() || /\p{Cc}/u.test(id)) continue;
        if (url.origin === "https://api.openai.com" && OPENAI_SPECIALIZED.test(id)) continue;
        if (Array.isArray(item.output_modalities) && !item.output_modalities.includes("text")) continue;
        const created = typeof item.created === "number" ? item.created * 1000 : Date.parse(item.created_at);
        dates.set(id, Math.max(dates.get(id) ?? 0, Number.isFinite(created) ? created : 0));
      }
      if (!nativeAnthropic || page.has_more !== true) break;
      const cursor = page.last_id;
      if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) return unavailable;
      cursors.add(cursor);
      url.searchParams.set("after_id", cursor);
    }
    // 有创建日期时按新到旧排列；无日期的条目保留服务端顺序。
    return { ok: true, models: [...dates].sort((a, b) => b[1] - a[1]).map(([id]) => id) };
  } catch {
    return unavailable;
  }
}

// 旧的网关引导仅需要模型名，目录查询失败时允许手动输入。
export async function fetchModels(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const catalog = await fetchModelCatalog({ baseUrl, key }, fetchImpl);
  return catalog.ok ? catalog.models : [];
}
