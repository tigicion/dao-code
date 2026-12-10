import { responsesFetch, usesResponses } from "../client/responses.js";

export type ValidateResult =
  | { ok: true }
  | { ok: false; reason: "invalid" } // 401/403:key 无效或无权调用该模型
  | { ok: false; reason: "no_models" } // 目录可访问，但账户没有可选模型
  | { ok: false; reason: "unreachable" } // 网络不通
  | { ok: false; reason: "timeout" } // 连上了但在 PROBE_TIMEOUT_MS 内没回(慢网关/推理模型),不等于网络不通
  | { ok: false; reason: "http"; status: number }; // 其它非 2xx

// 京东 llm-gw 这类网关实测:建连 2–5s + GLM 首包 4–10s,总耗时常见 9–16s;10s 会把可用模型误判为不可用。
export const PROBE_TIMEOUT_MS = 30_000;

/**
 * 用一发最小 chat 请求确认"这个 key 能调这个模型"。
 * /models 只能证明 key 有效,不能证明模型有权限(网关全量列表、套餐公开清单都可能列出无权模型),
 * 所以凡是要落盘或切换的模型,都以这一发探针为准。
 */
export async function probeModel(
  cred: { baseUrl: string; key: string; model: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ValidateResult> {
  const baseUrl = cred.baseUrl.replace(/\/+$/, "");
  const useResponses = usesResponses(baseUrl, cred.model);
  const send = useResponses ? responsesFetch(fetchImpl) : fetchImpl;
  let res: Response;
  try {
    res = await send(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cred.key}` },
      body: JSON.stringify({ model: cred.model, messages: [{ role: "user", content: "1" }], max_tokens: useResponses ? 16 : 1 }),
    });
  } catch (error) {
    return { ok: false, reason: (error as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "unreachable" };
  }
  if (res.ok) return { ok: true };
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "invalid" };
  return { ok: false, reason: "http", status: res.status };
}
