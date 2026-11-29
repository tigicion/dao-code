import { DEFAULTS, type Provider } from "./profiles.js";

// 部分 Coding Plan 只有推理端点。公开目录仅作套餐候选；具体账户的使用权限由服务商验证。
const planEndpoints = new Set([DEFAULTS.volcengine.baseUrl, DEFAULTS.qianfan.baseUrl, DEFAULTS.zhipu.baseUrl]);
const catalogUrl = "https://models.dev/api.json";
const cacheDuration = 10 * 60_000;

interface PublicModel {
  id?: string;
  release_date?: string;
  tool_call?: boolean;
  modalities?: { input?: string[]; output?: string[] };
}

interface PublicProvider {
  api?: string;
  models?: Record<string, PublicModel>;
}

type PlanModels = Map<string, string[]>;
const cached = new WeakMap<typeof fetch, { until: number; request: Promise<PlanModels> }>();
const trimSlash = (url: string) => url.replace(/\/+$/, "");

async function downloadPlans(fetchImpl: typeof fetch): Promise<PlanModels> {
  const res = await fetchImpl(catalogUrl, { signal: AbortSignal.timeout(5000), credentials: "omit" });
  if (!res.ok) throw new Error("套餐目录不可用");
  const catalog = await res.json() as Record<string, PublicProvider>;
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw new Error("套餐目录格式错误");
  const datesByEndpoint = new Map<string, Map<string, string>>();
  for (const entry of Object.values(catalog)) {
    if (typeof entry?.api !== "string") continue;
    const endpoint = trimSlash(entry.api);
    if (!planEndpoints.has(endpoint)) continue;
    const dates = datesByEndpoint.get(endpoint) ?? new Map<string, string>();
    for (const model of Object.values(entry.models ?? {})) {
      if (typeof model?.id !== "string" || !model.id.trim() || /\p{Cc}/u.test(model.id)) continue;
      if (model.tool_call !== true || !model.modalities?.input?.includes("text") || !model.modalities?.output?.includes("text")) continue;
      const date = typeof model.release_date === "string" ? model.release_date : "";
      if (!dates.has(model.id) || date > dates.get(model.id)!) dates.set(model.id, date);
    }
    datesByEndpoint.set(endpoint, dates);
  }
  const result: PlanModels = new Map();
  for (const [endpoint, dates] of datesByEndpoint) {
    result.set(endpoint, [...dates].sort((a, b) => b[1].localeCompare(a[1])).map(([id]) => id));
  }
  return result;
}

export async function fetchPlanModels(provider: Provider, baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const endpoint = trimSlash(baseUrl);
  if (endpoint !== DEFAULTS[provider].baseUrl || !planEndpoints.has(endpoint)) return [];
  let entry = cached.get(fetchImpl);
  if (!entry || entry.until <= Date.now()) {
    entry = { until: Date.now() + cacheDuration, request: downloadPlans(fetchImpl) };
    cached.set(fetchImpl, entry);
  }
  try {
    return [...((await entry.request).get(endpoint) ?? [])];
  } catch {
    if (cached.get(fetchImpl) === entry) cached.delete(fetchImpl);
    return [];
  }
}
