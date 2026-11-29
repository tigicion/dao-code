import { describe, expect, it, vi } from "vitest";
import { discoverModels, prepareAccount } from "./account_models.js";
import { DEFAULTS } from "./profiles.js";

const providerAccount = { provider: "deepseek", baseUrl: DEFAULTS.deepseek.baseUrl, key: "test-key" } as const;
const planAccount = { provider: "zhipu", baseUrl: DEFAULTS.zhipu.baseUrl, key: "test-plan-key" } as const;
const publicCatalog = "https://models.dev/api.json";

describe("账户模型选择", () => {
  it("首次配置从账户目录选择有创建时间的最新模型，无需额外推理请求", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { id: DEFAULTS.deepseek.model, created: 10 }, { id: "new-chat", created: 20 },
    ] }));
    expect(await prepareAccount(providerAccount, fetchImpl)).toEqual({ ok: true, model: "new-chat" });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${providerAccount.baseUrl}/models`]);
  });

  it("账户返回空清单时保留空结果，不使用公开或内置候选", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [] }));
    expect(await discoverModels(planAccount, fetchImpl)).toEqual({ source: "account", models: [] });
    expect(await prepareAccount(planAccount, fetchImpl)).toEqual({ ok: false, reason: "no_models" });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(`${planAccount.baseUrl}/models`));
  });

  it("套餐目录不支持时检查公开候选的模型授权，新模型未获授权时校验默认模型", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ plan: {
        api: planAccount.baseUrl,
        models: { next: { id: "next-plan-model", tool_call: true, modalities: { input: ["text"], output: ["text"] } } },
      } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await prepareAccount(planAccount, fetchImpl)).toEqual({ ok: true, model: DEFAULTS.zhipu.model });
    const calls = fetchImpl.mock.calls;
    const chat = `${planAccount.baseUrl}/chat/completions`;
    expect(calls.map(([url]) => url)).toEqual([`${planAccount.baseUrl}/models`, publicCatalog, chat, chat]);
    const publicRequest = calls[1]?.[1];
    expect(new Headers(publicRequest?.headers).has("Authorization")).toBe(false);
    expect(publicRequest?.credentials).toBe("omit");
    expect(calls.slice(2).map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual(["next-plan-model", DEFAULTS.zhipu.model]);
    for (const [, init] of calls.slice(2)) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${planAccount.key}`);
    }
  });

  it("账户目录拒绝密钥时不会访问公开目录；套餐只在原端点确认鉴权", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 401 }));
    expect(await discoverModels(planAccount, fetchImpl)).toEqual({ source: "invalid" });
    expect(await prepareAccount(planAccount, fetchImpl)).toEqual({ ok: false, reason: "invalid" });
    expect(await prepareAccount(providerAccount, fetchImpl)).toEqual({ ok: false, reason: "invalid" });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${planAccount.baseUrl}/models`, `${planAccount.baseUrl}/models`, `${planAccount.baseUrl}/chat/completions`,
      `${providerAccount.baseUrl}/models`,
    ]);
  });

  it("离线时目录不可用；默认模型也无法校验时不接受新账户", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline"));
    expect(await discoverModels(providerAccount, fetchImpl)).toEqual({ source: "unavailable" });
    expect(await prepareAccount(providerAccount, fetchImpl)).toEqual({ ok: false, reason: "unreachable" });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${providerAccount.baseUrl}/models`, `${providerAccount.baseUrl}/models`, `${providerAccount.baseUrl}/chat/completions`,
    ]);
  });
});
