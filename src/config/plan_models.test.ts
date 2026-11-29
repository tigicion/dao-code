import { describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "./profiles.js";
import { fetchPlanModels } from "./plan_models.js";

describe("公开套餐模型目录", () => {
  const chat = { tool_call: true, modalities: { input: ["text"], output: ["text"] } };

  it("精确匹配套餐端点；只取能输出文本并调用工具的模型，按发布日期排序", async () => {
    const catalog = {
      other: { api: "https://open.bigmodel.cn/api/paas/v4", models: { extra: { ...chat, id: "extra" } } },
      plan: { api: DEFAULTS.zhipu.baseUrl + "/", models: {
        a: { ...chat, id: "old", release_date: "2025-02" },
        b: { ...chat, id: "latest", release_date: "2026-01-09" },
        c: { ...chat, id: "no-tools", tool_call: false },
        d: { ...chat, id: "image", modalities: { input: ["text"], output: ["image"] } },
      } },
    };
    const fetchImpl = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(url).toBe("https://models.dev/api.json");
      expect(init?.headers).toBeUndefined();
      expect(init?.credentials).toBe("omit");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json(catalog);
    });
    expect(await Promise.all([
      fetchPlanModels("zhipu", DEFAULTS.zhipu.baseUrl, fetchImpl),
      fetchPlanModels("qianfan", DEFAULTS.qianfan.baseUrl, fetchImpl),
    ])).toEqual([["latest", "old"], []]);
    expect(await fetchPlanModels("zhipu", DEFAULTS.zhipu.baseUrl, fetchImpl)).toEqual(["latest", "old"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("自定义网关及非套餐供应商跳过公开目录", async () => {
    const fetchImpl = vi.fn(async () => Response.json({}));
    expect(await fetchPlanModels("zhipu", "https://gateway.local", fetchImpl)).toEqual([]);
    expect(await fetchPlanModels("deepseek", DEFAULTS.deepseek.baseUrl, fetchImpl)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("服务故障后允许下次重试", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ plan: { api: DEFAULTS.volcengine.baseUrl, models: {
        model: { ...chat, id: "next" },
      } } }));
    expect(await fetchPlanModels("volcengine", DEFAULTS.volcengine.baseUrl, fetchImpl)).toEqual([]);
    expect(await fetchPlanModels("volcengine", DEFAULTS.volcengine.baseUrl, fetchImpl)).toEqual(["next"]);
  });

  it("缓存到期后能看到新发布的套餐模型", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      let current = "first";
      const fetchImpl = vi.fn(async () => Response.json({ plan: { api: DEFAULTS.zhipu.baseUrl, models: {
        [current]: { ...chat, id: current },
      } } }));
      expect(await fetchPlanModels("zhipu", DEFAULTS.zhipu.baseUrl, fetchImpl)).toEqual(["first"]);
      current = "new";
      now.mockReturnValue(11 * 60_000);
      expect(await fetchPlanModels("zhipu", DEFAULTS.zhipu.baseUrl, fetchImpl)).toEqual(["new"]);
    } finally {
      now.mockRestore();
    }
  });
});
