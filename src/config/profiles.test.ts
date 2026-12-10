import { afterEach, describe, it, expect } from "vitest";
import { migrateConfig, DEFAULTS, supportsVision, contextWindowFor, outputLimitFor, isOfficialEndpoint, isPlanEndpoint, officialProviderOf, rememberReportedModels, forgetReportedModels, rememberKnownModels } from "./profiles.js";

describe("migrateConfig", () => {
  it("wraps a legacy { apiKey } config into a default deepseek profile", () => {
    const out = migrateConfig({ apiKey: "sk-legacy", baseUrl: "https://x", model: "m1" });
    expect(out.version).toBe(2);
    expect(out.activeProfile).toBe("default");
    expect(out.profiles.default).toEqual({
      provider: "deepseek",
      baseUrl: "https://x",
      model: "m1",
      key: "sk-legacy",
    });
  });

  it("fills baseUrl/model defaults when the legacy config omits them", () => {
    const out = migrateConfig({ apiKey: "sk-legacy" });
    expect(out.profiles.default!.baseUrl).toBe(DEFAULTS.deepseek.baseUrl);
    expect(out.profiles.default!.model).toBe(DEFAULTS.deepseek.model);
  });

  it("produces an empty profile set when no key is stored", () => {
    const out = migrateConfig({ baseUrl: "https://x" });
    expect(out.profiles).toEqual({});
    expect(out.activeProfile).toBe("default");
  });

  it("returns a v2 config unchanged", () => {
    const v2 = {
      version: 2 as const,
      onboardingComplete: true,
      activeProfile: "work",
      profiles: {
        work: { provider: "deepseek" as const, baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro", key: "sk-w" },
      },
    };
    expect(migrateConfig(v2)).toEqual(v2);
  });

  it("treats a corrupt/empty value as a fresh config", () => {
    expect(migrateConfig(null).profiles).toEqual({});
    expect(migrateConfig(undefined).profiles).toEqual({});
  });
});

describe("migrateConfig · 已下线 provider", () => {
  it("丢弃 anthropic 等不再支持的档案,保留其余", () => {
    const cfg = migrateConfig({
      version: 2,
      activeProfile: "claude",
      profiles: {
        claude: { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5", key: "k" },
        ds: { provider: "deepseek", baseUrl: DEFAULTS.deepseek.baseUrl, model: "deepseek-v4-pro", key: "k" },
      },
    });
    expect(Object.keys(cfg.profiles)).toEqual(["ds"]);
  });
});

describe("isOfficialEndpoint", () => {
  it.each(["https://api.minimax.cn/v1", "https://api.minimaxi.com/v1"])("recognizes direct MiniMax accounts at %s and retains their saved model", (baseUrl) => {
    expect(DEFAULTS.minimax).toEqual({ baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M3.1-Flash" });
    const profile = { provider: "minimax", baseUrl, model: "MiniMax-M4" };
    expect(isOfficialEndpoint("minimax", DEFAULTS.minimax.baseUrl)).toBe(true);
    expect(officialProviderOf(profile.baseUrl + "/")).toBe("minimax");
    expect(officialProviderOf("https://api.minimax.io.example/v1")).toBeUndefined();
    expect(migrateConfig({ version: 2, activeProfile: "work", profiles: { work: profile } }).profiles.work).toEqual(profile);
  });
  it("尾斜杠不影响判断,自定义网关返回 false", () => {
    expect(isOfficialEndpoint("deepseek", "https://api.deepseek.com/")).toBe(true);
    expect(isOfficialEndpoint("deepseek", "https://api.deepseek.com//")).toBe(true);
    expect(isOfficialEndpoint("zhipu", DEFAULTS.zhipu.baseUrl)).toBe(true);
    expect(isOfficialEndpoint("deepseek", "https://gw.example.com/v1")).toBe(false);
    expect(isOfficialEndpoint("deepseek", DEFAULTS.zhipu.baseUrl)).toBe(false);
  });
  it("officialProviderOf 按端点反查", () => {
    expect(officialProviderOf(DEFAULTS.qianfan.baseUrl + "/")).toBe("qianfan");
    expect(officialProviderOf("https://gw.example.com/v1")).toBeUndefined();
  });
});

describe("模型属性:账户目录 > models.dev 索引 > 默认值", () => {
  afterEach(() => { forgetReportedModels(); rememberKnownModels({}); });

  it("两个来源都没有:窗口 1M、不支持图片、不限制输出", () => {
    expect(contextWindowFor("unknown-model")).toBe(1_000_000);
    expect(supportsVision("unknown-model")).toBe(false);
    expect(outputLimitFor("unknown-model", 256_000)).toBe(256_000);
  });

  it("models.dev 索引兜底,模型名忽略大小写", () => {
    rememberKnownModels({ "glm-5.1": { id: "glm-5.1", contextWindow: 200_000, maxOutputTokens: 131_072, vision: false } });
    expect(contextWindowFor("GLM-5.1")).toBe(200_000);
    expect(outputLimitFor("glm-5.1", 256_000)).toBe(131_072);
    expect(outputLimitFor("glm-5.1", 64_000)).toBe(64_000);
  });

  it("账户目录覆盖索引;没给的字段沿用索引;切账户后清空", () => {
    rememberKnownModels({ "deepseek-v4-pro": { id: "deepseek-v4-pro", contextWindow: 1_000_000, maxOutputTokens: 384_000, vision: false } });
    rememberReportedModels([
      { id: "deepseek-v4-pro", contextWindow: 1_048_576 },
      { id: "doubao-seed-2-1-pro-260628", contextWindow: 262_144, vision: true },
    ]);
    expect(contextWindowFor("deepseek-v4-pro")).toBe(1_048_576);
    expect(outputLimitFor("deepseek-v4-pro", 1_000_000)).toBe(384_000);
    expect(contextWindowFor("Doubao-Seed-2-1-Pro-260628")).toBe(262_144);
    expect(supportsVision("doubao-seed-2-1-pro-260628")).toBe(true);
    forgetReportedModels();
    expect(contextWindowFor("doubao-seed-2-1-pro-260628")).toBe(1_000_000);
    expect(contextWindowFor("deepseek-v4-pro")).toBe(1_000_000);
  });
});

describe("isPlanEndpoint", () => {
  it("只有三家编码套餐的官方端点算套餐", () => {
    expect(isPlanEndpoint("volcengine", DEFAULTS.volcengine.baseUrl + "/")).toBe(true);
    expect(isPlanEndpoint("qianfan", DEFAULTS.qianfan.baseUrl)).toBe(true);
    expect(isPlanEndpoint("zhipu", DEFAULTS.zhipu.baseUrl)).toBe(true);
    expect(isPlanEndpoint("deepseek", DEFAULTS.deepseek.baseUrl)).toBe(false);
    expect(isPlanEndpoint("volcengine", "https://ark.cn-beijing.volces.com/api/v3")).toBe(false);
  });
});

describe("DEFAULTS.volcengine", () => {
  it("points at the coding-plan base url with deepseek-v4-pro as default model", () => {
    expect(DEFAULTS.volcengine).toEqual({
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
      model: "deepseek-v4-pro",
    });
  });
});

describe("DEFAULTS.qianfan", () => {
  it("points at the token-plan base url with deepseek-v4-pro as default model", () => {
    expect(DEFAULTS.qianfan).toEqual({
      baseUrl: "https://qianfan.baidubce.com/v2/tokenplan/personal",
      model: "deepseek-v4-pro",
    });
  });
});

describe("DEFAULTS.zhipu", () => {
  it("points at the coding-plan base url with glm-5.3 as default model", () => {
    expect(DEFAULTS.zhipu).toEqual({
      baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
      model: "glm-5.3",
    });
  });
});
