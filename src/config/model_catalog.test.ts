import { describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "./profiles.js";
import { discoverModels, fetchAccountCatalog, fetchModelIds, prepareAccount } from "./model_catalog.js";
import type { ModelsDevSnapshot } from "./models_dev.js";

const deepseek = { provider: "deepseek", baseUrl: DEFAULTS.deepseek.baseUrl, key: "test-key" } as const;
const zhipu = { provider: "zhipu", baseUrl: DEFAULTS.zhipu.baseUrl, key: "test-plan-key" } as const;
const volcengine = { provider: "volcengine", baseUrl: DEFAULTS.volcengine.baseUrl, key: "ark-key" } as const;
const gateway = { provider: "deepseek", baseUrl: "http://llm-gw.jd.local/v1", key: "gw-x" } as const;
const qianfan = { provider: "qianfan", baseUrl: DEFAULTS.qianfan.baseUrl, key: "qf-key" } as const;
const urlsOf = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(([url]) => String(url));

// 结构取自火山方舟 /models 的真实返回:整个平台目录,带嵌套模态、工具能力、状态。
const arkItem = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  created: 100,
  status: "Published",
  api_supported: { "chat/completions": true },
  modalities: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  features: { tools: { function_calling: true } },
  context_window: 262_144,
  token_limits: { context_window: 262_144, max_output_token_length: 32_768 },
  ...extra,
});

describe("fetchAccountCatalog", () => {
  it.each(["https://api.minimax.io/v1", "https://api.minimax.cn/v1", "https://api.minimaxi.com/v1"])("discovers M4 from the MiniMax account at %s", async (baseUrl) => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "MiniMax-M4" }] }));
    const catalog = await discoverModels({ provider: "minimax", baseUrl, key: "test-key" }, { fetchImpl });
    expect(catalog).toEqual({ source: "account", models: [{ id: "MiniMax-M4" }] });
    expect(fetchImpl).toHaveBeenCalledWith(baseUrl + "/models", expect.objectContaining({
      headers: { Authorization: "Bearer test-key" },
    }));
  });
  it("剔除视频/图片/向量/无工具/退役条目,保留可用于编码的模型", async () => {
    const data = [
      arkItem("doubao-seed-2-1-pro-260628", { created: 300 }),
      arkItem("doubao-seedance-2-5-flash", { modalities: { input_modalities: ["text"], output_modalities: ["video"] }, features: { tools: { function_calling: false } } }),
      arkItem("doubao-embedding-text", { api_supported: { embeddings: true }, modalities: null }),
      arkItem("hyper3d-gen2", { api_supported: null, modalities: null, features: { tools: { function_calling: false } } }),
      arkItem("doubao-seed-character", { features: { tools: { function_calling: false } } }),
      arkItem("doubao-seed-2-0-pro", { status: "Retiring" }),
      arkItem("qwen3-32b", { created: 200, modalities: { input_modalities: ["text"], output_modalities: ["text"] } }),
    ];
    const fetchImpl = vi.fn(async () => Response.json({ data }));
    const result = await fetchAccountCatalog(volcengine, fetchImpl);
    expect(result).toEqual({
      ok: true,
      models: [
        { id: "doubao-seed-2-1-pro-260628", contextWindow: 262_144, maxOutputTokens: 32_768, vision: true },
        { id: "qwen3-32b", contextWindow: 262_144, maxOutputTokens: 32_768, vision: false },
      ],
    });
    expect(urlsOf(fetchImpl)).toEqual([`${volcengine.baseUrl}/models`]);
  });

  it("读取扁平字段(DeepSeek 形态);没声明能力的条目一律放行", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [
      { id: "deepseek-flash", context_window: 1_048_576, max_output_tokens: 393_216, input_modalities: ["text", "image"], output_modalities: ["text"] },
      { id: "bare-gateway-model" },
    ] }));
    expect(await fetchAccountCatalog(deepseek, fetchImpl)).toEqual({ ok: true, models: [
      { id: "deepseek-flash", contextWindow: 1_048_576, maxOutputTokens: 393_216, vision: true },
      { id: "bare-gateway-model" },
    ] });
  });

  it("去重取最新,按创建时间新到旧;无日期保持服务端顺序;OpenAI 专用模型按名字排除", async () => {
    const data = [
      { id: "undated" }, { id: "old", created: 1 }, { id: "future-new-model", created: 10 },
      { id: "future-new-model", created: 2 }, { id: "same-day", created: 10 },
      { id: "gpt-image-1", created: 30 }, { id: "gpt-4o-mini-tts", created: 20 }, { id: 42 }, { id: "" },
    ];
    const result = await fetchAccountCatalog({ provider: "openai", baseUrl: "https://api.openai.com/v1/", key: "k" }, async (url, opts) => {
      expect(url).toBe("https://api.openai.com/v1/models");
      expect(opts?.redirect).toBe("error");
      return Response.json({ data });
    });
    expect(result.ok && result.models.map((m) => m.id)).toEqual(["future-new-model", "same-day", "old", "undated"]);
  });

  it("区分空目录、拒绝认证、不可用和无效响应", async () => {
    const run = (response: Response | Error) => fetchAccountCatalog(deepseek, async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    expect(await run(Response.json({ data: [] }))).toEqual({ ok: true, models: [] });
    expect(await run(new Response(null, { status: 401 }))).toEqual({ ok: false, reason: "invalid" });
    expect(await run(new Response(null, { status: 403 }))).toEqual({ ok: false, reason: "unavailable" });
    expect(await run(Response.json({ models: [] }))).toEqual({ ok: false, reason: "unavailable" });
    expect(await run(new TypeError("offline"))).toEqual({ ok: false, reason: "unavailable" });
  });

  it("fetchModelIds 只给 ID,失败给 []", async () => {
    expect(await fetchModelIds(gateway, async () => Response.json({ data: [{ id: "GLM-5.3-joybuilder" }] }))).toEqual(["GLM-5.3-joybuilder"]);
    expect(await fetchModelIds(gateway, async () => new Response(null, { status: 404 }))).toEqual([]);
  });
});

describe("discoverModels", () => {
  const snapshot: ModelsDevSnapshot = {
    format: 1,
    fetchedAt: 0,
    plans: {
      "volcengine-coding-plan": [{ id: "glm-5.4", contextWindow: 1_000_000 }, { id: "deepseek-v4-pro" }],
      "zhipuai-coding-plan": [{ id: "glm-5.4" }],
    },
    models: {},
  };
  const modelsDev = async () => snapshot;

  it("火山/智谱套餐只列 models.dev 套餐清单,不请求端点的平台目录", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "qwen2-5-72b-20240919" }] }));
    expect(await discoverModels(volcengine, { fetchImpl, modelsDev })).toEqual({ source: "plan", models: snapshot.plans["volcengine-coding-plan"] });
    expect(await discoverModels(zhipu, { fetchImpl, modelsDev })).toEqual({ source: "plan", models: [{ id: "glm-5.4" }] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("套餐清单拿不到时宁可不列,不退回平台目录", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "x" }] }));
    expect(await discoverModels(volcengine, { fetchImpl, modelsDev: async () => null })).toEqual({ source: "unavailable" });
    expect(await discoverModels(volcengine, { fetchImpl })).toEqual({ source: "unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("千帆 tokenplan 端点的 /models 本身就是套餐清单", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "glm-5.3" }] }));
    expect(await discoverModels(qianfan, { fetchImpl, modelsDev })).toEqual({ source: "plan", models: [{ id: "glm-5.3" }] });
    expect(urlsOf(fetchImpl)).toEqual([`${qianfan.baseUrl}/models`]);
  });

  it("非套餐端点用账户目录;拒绝密钥 → invalid;不可用 → unavailable", async () => {
    expect(await discoverModels(deepseek, { fetchImpl: async () => Response.json({ data: [{ id: "a" }] }) })).toEqual({ source: "account", models: [{ id: "a" }] });
    expect(await discoverModels(gateway, { fetchImpl: async () => new Response(null, { status: 401 }) })).toEqual({ source: "invalid" });
    expect(await discoverModels(deepseek, { fetchImpl: async () => new Response(null, { status: 404 }) })).toEqual({ source: "unavailable" });
  });
});

describe("prepareAccount", () => {
  it("编码套餐官方端点直接探针渠道默认模型,不看平台目录", async () => {
    const fetchImpl = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(null, { status: 200 }));
    expect(await prepareAccount(volcengine, fetchImpl)).toEqual({ ok: true, model: DEFAULTS.volcengine.model });
    expect(urlsOf(fetchImpl)).toEqual([`${volcengine.baseUrl}/chat/completions`]);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
    expect(body.model).toBe(DEFAULTS.volcengine.model);
  });

  it("编码套餐默认模型探针失败 → 原样返回失败原因", async () => {
    expect(await prepareAccount(zhipu, async () => new Response(null, { status: 401 }))).toEqual({ ok: false, reason: "invalid" });
  });

  it("账户目录含渠道默认模型时用默认,不追最新;不发探针", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [
      { id: "new-chat", created: 20 }, { id: DEFAULTS.deepseek.model, created: 10 },
    ] }));
    expect(await prepareAccount(deepseek, fetchImpl)).toEqual({ ok: true, model: DEFAULTS.deepseek.model });
    expect(urlsOf(fetchImpl)).toEqual([`${deepseek.baseUrl}/models`]);
  });

  it("目录不含默认模型时用目录首项(如自定义网关)", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "GLM-5.3-joybuilder" }] }));
    expect(await prepareAccount(gateway, fetchImpl)).toEqual({ ok: true, model: "GLM-5.3-joybuilder" });
  });

  it("目录为空 → no_models;拒绝密钥 → invalid", async () => {
    expect(await prepareAccount(deepseek, async () => Response.json({ data: [] }))).toEqual({ ok: false, reason: "no_models" });
    expect(await prepareAccount(deepseek, async () => new Response(null, { status: 401 }))).toEqual({ ok: false, reason: "invalid" });
  });

  it("目录不可用时探针默认模型;离线则不接受新账户", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await prepareAccount(deepseek, fetchImpl)).toEqual({ ok: true, model: DEFAULTS.deepseek.model });
    expect(urlsOf(fetchImpl)).toEqual([`${deepseek.baseUrl}/models`, `${deepseek.baseUrl}/chat/completions`]);
    expect(await prepareAccount(deepseek, vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline")))).toEqual({ ok: false, reason: "unreachable" });
  });
});
