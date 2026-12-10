// 凭证档案(profile)数据模型:一个 profile = { provider + 凭证 + baseUrl + 默认 model }。
// 多 key 切换 = 切 profile;多 provider = profile 带不同 provider;未来订阅 = 另一种凭证类型。
// 不引入"用户(user)"概念——DAO 是本地 CLI,DeepSeek 无账号体系,user 等于给不存在的登录服务器建模。

export type Provider = "deepseek" | "openai" | "volcengine" | "qianfan" | "zhipu" | "minimax";

export interface Profile {
  provider: Provider;
  baseUrl: string;
  model: string;
  key?: string; // 明文落盘时内联;存进钥匙串时改用 keyRef
  keyRef?: string; // 如 "keychain:dao/work"
}

export interface ProfilesConfig {
  version: 2;
  onboardingComplete?: boolean;
  activeProfile: string;
  profiles: Record<string, Profile>;
}

export const DEFAULTS: Record<Provider, { baseUrl: string; model: string }> = {
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro" },
  volcengine: { baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3", model: "deepseek-v4-pro" },
  qianfan: { baseUrl: "https://qianfan.baidubce.com/v2/tokenplan/personal", model: "deepseek-v4-pro" },
  // 智谱 GLM 编码套餐(Coding Plan):套餐 key 须打专属 Coding 端点(OpenAI Chat Completion 协议),
  // 与平台通用端点 open.bigmodel.cn/api/paas/v4 的 key 不通用(官方文档 coding-plan/quick-start)。
  zhipu: { baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", model: "glm-5.3" },
  minimax: { baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M3.1-Flash" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-6-astra" },
};

export const PROVIDERS = Object.keys(DEFAULTS) as Provider[];
export const isProvider = (value: unknown): value is Provider =>
  typeof value === "string" && (PROVIDERS as string[]).includes(value);

/** 端点比较的唯一口径:去掉尾部斜杠。 */
export const normalizeBaseUrl = (url: string): string => url.replace(/\/+$/, "");

/** 是否为该 provider 的官方端点(而非自定义网关)。所有"内置 vs 网关"的分支都走这里。 */
export function isOfficialEndpoint(provider: Provider, baseUrl: string): boolean {
  const endpoint = normalizeBaseUrl(baseUrl);
  if (provider === "minimax") {
    return [DEFAULTS.minimax.baseUrl, "https://api.minimax.cn/v1", "https://api.minimaxi.com/v1"].includes(endpoint.toLowerCase());
  }
  return endpoint === DEFAULTS[provider].baseUrl;
}

/** 按 baseUrl 反查官方 provider;自定义网关返回 undefined。 */
export function officialProviderOf(baseUrl: string): Provider | undefined {
  return PROVIDERS.find((provider) => isOfficialEndpoint(provider, baseUrl));
}

/**
 * 编码套餐端点(按订阅计费)。/model 只列套餐清单:
 * - 火山、智谱:端点的 /models 是整个平台目录,套餐清单取 models.dev 的对应条目(value);
 * - 千帆:tokenplan 端点的 /models 本身就是套餐清单(value 为 null)。
 */
export const PLAN_CATALOGS: Partial<Record<Provider, string | null>> = {
  volcengine: "volcengine-coding-plan",
  zhipu: "zhipuai-coding-plan",
  qianfan: null,
};

export const isPlanEndpoint = (provider: Provider, baseUrl: string): boolean =>
  provider in PLAN_CATALOGS && isOfficialEndpoint(provider, baseUrl);

// 模型属性。没有写死的模型表——模型会持续发布和下线,属性一律来自线上:
// 当前账户目录报告的值 > models.dev 全局索引 > 默认值。
export interface ModelInfo {
  id: string;
  contextWindow: number; // tok
  vision?: boolean; // 支持图片输入
  maxOutputTokens?: number; // 输出上限,省略时沿用调用方设置
}

/** 线上目录给出的模型属性;字段缺失表示来源没说。 */
export type ReportedModelInfo = { id: string } & Partial<Omit<ModelInfo, "id">>;

// 两个来源都按小写 ID 索引。reported 只保存当前账户的,切账户时清空。
const reported = new Map<string, ReportedModelInfo>();
let known: Record<string, ReportedModelInfo> = {};

// 两个来源都查不到时的窗口回退值;真正的兜底是撞上限后的反应式压缩。
const DEFAULT_CONTEXT_WINDOW = 1_000_000;

export function rememberReportedModels(models: readonly ReportedModelInfo[]): void {
  reported.clear();
  for (const m of models) reported.set(m.id.toLowerCase(), m);
}

export function forgetReportedModels(): void {
  reported.clear();
}

/** 载入 models.dev 全局索引(键为小写 ID)。 */
export function rememberKnownModels(models: Record<string, ReportedModelInfo>): void {
  known = models;
}

/** 模型属性的唯一查询口,模型名忽略大小写。 */
export function modelInfo(model: string): ModelInfo {
  const key = model.toLowerCase();
  const info: ModelInfo = { id: model, contextWindow: DEFAULT_CONTEXT_WINDOW };
  for (const source of [known[key], reported.get(key)]) {
    if (source?.contextWindow) info.contextWindow = source.contextWindow;
    if (source?.maxOutputTokens) info.maxOutputTokens = source.maxOutputTokens;
    if (source?.vision !== undefined) info.vision = source.vision;
  }
  return info;
}

/** 当前 model 是否支持图片输入。没有来源确认的模型一律视为不支持。 */
export function supportsVision(model: string): boolean {
  return modelInfo(model).vision === true;
}

/**
 * 用于初始化 CONTEXT_WINDOW 和 /model 切换时联动(用户手动 /context-window 或
 * DAO_CONTEXT_WINDOW 覆盖时,手动值优先,不随模型切换改变)。
 */
export function contextWindowFor(model: string): number {
  return modelInfo(model).contextWindow;
}

/** 限制已知模型的输出天花板,避免长输出重试发送超过服务端上限的预算。 */
export function outputLimitFor(model: string, requested: number): number {
  return Math.min(requested, modelInfo(model).maxOutputTokens ?? requested);
}

function isV2(raw: unknown): raw is ProfilesConfig {
  return !!raw && typeof raw === "object" && (raw as { version?: unknown }).version === 2;
}

// 旧版 { apiKey, baseUrl?, model? } 或 v2 → 规范化的 v2(内存形态)。null/损坏 → 全新空档案。
export function migrateConfig(raw: unknown): ProfilesConfig {
  if (isV2(raw)) {
    // 已下线的 provider(如 anthropic)的档案直接丢弃,避免 DEFAULTS[provider] 查空。
    const profiles = Object.fromEntries(Object.entries(raw.profiles ?? {}).filter(([, p]) => isProvider(p?.provider)));
    return { ...raw, profiles };
  }
  const legacy = (raw && typeof raw === "object" ? raw : {}) as {
    apiKey?: unknown;
    baseUrl?: unknown;
    model?: unknown;
  };
  if (typeof legacy.apiKey === "string" && legacy.apiKey) {
    return {
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          provider: "deepseek",
          baseUrl: typeof legacy.baseUrl === "string" ? legacy.baseUrl : DEFAULTS.deepseek.baseUrl,
          model: typeof legacy.model === "string" ? legacy.model : DEFAULTS.deepseek.model,
          key: legacy.apiKey,
        },
      },
    };
  }
  return { version: 2, activeProfile: "default", profiles: {} };
}

export interface ResolvedCredential {
  key: string;
  provider: Provider;
  baseUrl: string;
  model: string;
  source: string; // "env:DEEPSEEK_API_KEY" | "env:ARK_API_KEY" | "profile:<name>"
}
