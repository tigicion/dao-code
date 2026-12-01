// 账户(profile)操作:供 /account 选择器与文本子命令共用(单一实现,UI 只是壳)。
import { saveProfiles, setActive, removeProfile, nextAccountName } from "../config/profiles_store.js";
import { DEFAULTS, isOfficialEndpoint, rememberReportedModels, forgetReportedModels, type Provider, type ProfilesConfig, type ResolvedCredential } from "../config/profiles.js";
import { resolveCredential, persistKey, type KeychainPort } from "../config/credential.js";
import { PROBE_TIMEOUT_MS, probeModel } from "../config/validate_key.js";
import { discoverModels, prepareAccount, type AccountModels } from "../config/model_catalog.js";
import { keychainAvailable, keychainDelete } from "../config/keychain.js";
import type { ModelsDevSnapshot } from "../config/models_dev.js";
import { t } from "../i18n/i18n.js";
import type { CommandResult } from "../commands/slash.js";

/** 账户相关的可变状态:当前 profiles 配置与生效凭证来源(profile:<名> / cli:--api-key / "")。 */
export interface AccountState {
  profilesCfg: ProfilesConfig;
  keySource: string;
}

export interface AccountStorage {
  keyFile: string;
  kc: KeychainPort;
}

export interface AccountRow { name: string; active: boolean; detail: string }

export interface AccountOps {
  list(): AccountRow[];
  add(key: string, name?: string, provider?: Provider, baseUrl?: string, model?: string): Promise<{ ok: boolean; name?: string; reason?: string }>;
  remove(name: string): Promise<boolean>;
  switchTo(name: string): Promise<boolean>;
  reasonText(reason?: string): string;
  /** /model 本地备选:目录拿不到时只列当前模型。 */
  listModels(): { model: string; active: boolean }[];
  /** 账户模型目录;null 表示目录不可用或请求已作废。 */
  listAccountModels(): Promise<AccountModels | null>;
  /** /model:无参列出目录(账户目录 > 套餐目录 > 本地备选);带参校验后切换并写回当前 profile。 */
  modelCommand(line: string): Promise<CommandResult>;
}

export interface AccountDeps extends AccountStorage {
  state: AccountState;
  /** 活引用:切换账户时就地改写。 */
  cfg: { apiKey: string; baseUrl: string; model: string; provider: Provider };
  currentModel(): string;
  /** 切换当前模型(cfg/session/上下文窗口一起变)。 */
  applyModel(model: string): void;
  /** 模型属性变了(载入新目录)后校正上下文窗口。 */
  onModelsLearned(): void;
  modelsDev(): Promise<ModelsDevSnapshot | null>;
}

// 持久化一个新账户:写 keychain/文件 → 落盘 config;落盘失败时回滚已写入的 keychain 条目。
export async function storeAccount(
  state: Pick<AccountState, "profilesCfg">, storage: AccountStorage,
  key: string, provider: Provider, baseUrl: string, model: string, name?: string,
): Promise<ResolvedCredential> {
  const target = name || nextAccountName(state.profilesCfg, provider, baseUrl);
  if (state.profilesCfg.profiles[target]) throw new Error(`账户已存在：${target}`);
  const stored = await persistKey(state.profilesCfg, target, { provider, baseUrl, model }, key, storage.kc, { preferKeychain: keychainAvailable() });
  const next = { ...stored.cfg, onboardingComplete: true };
  try {
    await saveProfiles(storage.keyFile, next);
  } catch (error) {
    if (stored.stored === "keychain") await storage.kc.delete(`dao/${target}`);
    throw error;
  }
  state.profilesCfg = next;
  return { key, provider, baseUrl, model, source: `profile:${target}` };
}

export function createAccountOps(deps: AccountDeps): AccountOps {
  const { state, cfg, kc, keyFile } = deps;
  const list = (): AccountRow[] =>
    Object.keys(state.profilesCfg.profiles).map((n) => {
      const p = state.profilesCfg.profiles[n]!;
      return { name: n, active: state.keySource === `profile:${n}`, detail: `${p.provider}/${p.model} · ${p.keyRef ? "钥匙串" : "文件"}` };
    });
  // 账户模型目录:账户切换(generation)或更新的请求(request)会让旧结果作废,防止旧账户的目录覆盖新账户。
  let accountGeneration = 0;
  let catalogRequest = 0;
  let lastCatalog: AccountModels | null | undefined;
  const listAccountModels = async (): Promise<AccountModels | null> => {
    const generation = accountGeneration;
    const request = ++catalogRequest;
    if (!cfg.apiKey) return null;
    const result = await discoverModels({ provider: cfg.provider, baseUrl: cfg.baseUrl, key: cfg.apiKey }, { modelsDev: deps.modelsDev });
    if (generation !== accountGeneration || request !== catalogRequest) return null;
    if (!("models" in result)) return (lastCatalog = null);
    rememberReportedModels(result.models);
    deps.onModelsLearned();
    return (lastCatalog = { source: result.source, models: result.models.map((m) => m.id) });
  };
  const listModels = () => (cfg.apiKey ? [{ model: deps.currentModel(), active: true }] : []);
  // 账户/模型变更串行执行,避免并发的切换、删除、添加交错写 config。
  let changes: Promise<unknown> = Promise.resolve();
  const changeAccount = <T,>(operation: () => Promise<T>): Promise<T> => {
    const result = changes.then(operation);
    changes = result.then(() => {}, () => {});
    return result;
  };
  // 切到某个凭证(null = 无可用账户):清空目录缓存并让进行中的目录请求作废。
  const activate = (credential: ResolvedCredential | null) => {
    accountGeneration++;
    lastCatalog = undefined;
    forgetReportedModels();
    cfg.apiKey = credential?.key ?? "";
    state.keySource = credential?.source ?? "";
    if (credential) {
      cfg.provider = credential.provider;
      cfg.baseUrl = credential.baseUrl;
      deps.applyModel(credential.model);
    }
  };
  // 先解析出新账户的凭据,成功后才落盘并激活;解析失败不改任何状态。
  const switchTo = (name: string): Promise<boolean> => changeAccount(async () => {
    if (!state.profilesCfg.profiles[name]) return false;
    const next = setActive(state.profilesCfg, name);
    const credential = await resolveCredential(next, kc);
    if (!credential) return false;
    await saveProfiles(keyFile, next);
    state.profilesCfg = next;
    activate(credential);
    return true;
  });
  // 删除当前账户时先解析替代账户的凭据,解析不到就不删;删完再清理钥匙串条目。
  const remove = (name: string): Promise<boolean> => changeAccount(async () => {
    const profile = state.profilesCfg.profiles[name];
    if (!profile) return false;
    const next = removeProfile(state.profilesCfg, name);
    const replacing = state.keySource === `profile:${name}`;
    const replacement = replacing ? await resolveCredential(next, kc) : null;
    if (replacing && next.profiles[next.activeProfile] && !replacement) return false;
    await saveProfiles(keyFile, next);
    state.profilesCfg = next;
    if (replacing) activate(replacement);
    if (profile.keyRef?.startsWith("keychain:")) await keychainDelete(profile.keyRef.slice("keychain:".length));
    return true;
  });
  // 添加:指定 model 则按该模型校验;否则按账户目录选首选模型(prepareAccount)→ 持久化 → 激活。
  const add = (key: string, name?: string, provider: Provider = "deepseek", baseUrl: string = DEFAULTS[provider].baseUrl, model?: string): Promise<{ ok: boolean; name?: string; reason?: string }> => changeAccount(async () => {
    const targetName = name?.trim() || nextAccountName(state.profilesCfg, provider, baseUrl);
    if (state.profilesCfg.profiles[targetName]) return { ok: false, reason: `账户已存在：${targetName}` };
    const account = { provider, baseUrl, key };
    const selected = model ? { ...(await probeModel({ ...account, model })), model } : await prepareAccount(account);
    if (!selected.ok) return { ok: false, reason: selected.reason };
    activate(await storeAccount(state, deps, key, provider, baseUrl, selected.model, targetName));
    return { ok: true, name: targetName };
  });
  const reasonText = (reason?: string): string =>
    reason === "no_models" ? t("validate.reason.no_models")
      : reason === "invalid" ? "key 无效(401/403)"
      : reason === "unreachable" ? "网络不通,连不上 provider"
      : reason === "timeout" ? `provider ${PROBE_TIMEOUT_MS / 1000} 秒内未响应,可稍后重试`
      : reason === "http" ? "provider 返回非 2xx"
      : reason ?? "未知原因";
  const modelCommand = (line: string): Promise<CommandResult> => changeAccount(async () => {
    const arg = line.trim().split(/\s+/).slice(1).join(" ");
    if (!cfg.apiKey) return { handled: true, output: "请先用 /account 添加 API key。" };
    if (!arg) {
      const catalog = await listAccountModels();
      const models = catalog?.models ?? listModels().map((entry) => entry.model);
      const source = catalog?.source === "account" ? "账户目录" : catalog?.source === "plan" ? "套餐目录" : "本地备选";
      return { handled: true, output: `${source}（当前 ${deps.currentModel()}）\n${models.join("\n") || "未列出模型"}\n/model <id> 选择模型` };
    }
    if (new RegExp("\\s|\\p{Cc}", "u").test(arg)) return { handled: true, output: "用法：/model <模型 ID>" };
    const catalog = lastCatalog === undefined ? await listAccountModels() : lastCatalog;
    const isPreset = isOfficialEndpoint(cfg.provider, cfg.baseUrl);
    const listedByAccount = catalog?.source === "account" && catalog.models.includes(arg);
    const localFallback = !catalog && listModels().some((entry) => entry.model === arg);
    // 内置 provider 且账户目录已列出的模型直接切;其余(自定义网关、套餐目录、未列出)先做模型级校验。
    if (!localFallback && !(isPreset && listedByAccount)) {
      const checked = await probeModel({ baseUrl: cfg.baseUrl, key: cfg.apiKey, model: arg });
      if (!checked.ok) {
        const reason = checked.reason === "invalid" ? "当前账户无权使用该模型，或密钥已失效" : reasonText(checked.reason);
        return { handled: true, output: `模型 ${arg} 未能通过校验（${reason}），当前仍为 ${deps.currentModel()}。` };
      }
    }
    if (state.keySource.startsWith("profile:")) {
      const name = state.profilesCfg.activeProfile;
      const profile = state.profilesCfg.profiles[name]!;
      const next = { ...state.profilesCfg, profiles: { ...state.profilesCfg.profiles, [name]: { ...profile, model: arg } } };
      await saveProfiles(keyFile, next);
      state.profilesCfg = next;
    }
    deps.applyModel(arg);
    return { handled: true, output: `已切换模型：${arg}` };
  });
  return { list, add, remove, switchTo, reasonText, listModels, listAccountModels, modelCommand };
}
