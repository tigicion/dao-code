import { fetchPlanModels } from "./plan_models.js";
import { DEFAULTS, type Provider } from "./profiles.js";
import { fetchModelCatalog, validateCredential, type ValidateResult } from "./validate_key.js";

type Account = { provider: Provider; baseUrl: string; key: string };
export type AccountModels = { source: "account" | "plan"; models: string[] };
type Directory = AccountModels | { source: "invalid" | "unavailable" };

/** 账户目录优先。只有对应套餐才可以使用公开候选目录。 */
export async function discoverModels(account: Account, fetchImpl: typeof fetch = fetch): Promise<Directory> {
  const online = await fetchModelCatalog(account, fetchImpl);
  if (online.ok) return { source: "account", models: online.models };
  if (online.reason === "invalid") return { source: "invalid" };
  const models = await fetchPlanModels(account.provider, account.baseUrl, fetchImpl);
  return models.length ? { source: "plan", models } : { source: "unavailable" };
}

type Prepared = { ok: true; model: string } | Exclude<ValidateResult, { ok: true }>;

/** 新账户用目录排序后的首选项。公开套餐清单不能证明该 key 有权调用，保存前做模型级校验。 */
export async function prepareAccount(account: Account, fetchImpl: typeof fetch = fetch): Promise<Prepared> {
  const catalog = await discoverModels(account, fetchImpl);
  const plan = ["volcengine", "qianfan", "zhipu"].includes(account.provider);
  if (catalog.source === "invalid" && !plan) return { ok: false, reason: "invalid" };
  if (catalog.source === "account" && !catalog.models.length) return { ok: false, reason: "no_models" };
  const fallback = DEFAULTS[account.provider].model;
  const model = "models" in catalog ? catalog.models[0]! : fallback;
  if (catalog.source === "account" && !plan) return { ok: true, model };
  const checked = await validateCredential({ ...account, model }, fetchImpl);
  if (checked.ok) return { ok: true, model };
  // 当前套餐可能尚未开放刚发布的模型，仍可用已知默认模型完成配置。
  if (plan && model !== fallback && checked.reason !== "unreachable") {
    const second = await validateCredential({ ...account, model: fallback }, fetchImpl);
    if (second.ok) return { ok: true, model: fallback };
  }
  return checked;
}
