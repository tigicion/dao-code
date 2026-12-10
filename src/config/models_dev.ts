// models.dev 公开模型目录:编码套餐清单 + 全局模型属性(窗口/输出上限/视觉)的来源。
// 原始 JSON 约 6.6MB,只提取需要的字段落盘缓存;过期才重新下载,下载失败沿用旧缓存。
// 安装包内带一份发版时的快照(src/data/models_dev_seed.ts)作初始数据,内网/离线首次运行也有属性可查。
// 快照每次整体替换、从不合并:models.dev 下架的模型随下次刷新消失,标为 deprecated 的不收录。
// 请求不带任何凭证。
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ReportedModelInfo } from "./profiles.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODELS_DEV_MAX_AGE_MS = 6 * 60 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;

/** 快照格式版本;提取逻辑变了就加一,旧格式的磁盘缓存自动作废。 */
export const SNAPSHOT_FORMAT = 1;

export interface ModelsDevSnapshot {
  format: number;
  fetchedAt: number;
  /** models.dev provider key(如 volcengine-coding-plan)→ 套餐内可用于编码的模型,新到旧。 */
  plans: Record<string, ReportedModelInfo[]>;
  /** 小写模型 ID → 属性(同一 ID 在各渠道的众数),用于服务端没报属性时兜底。 */
  models: Record<string, ReportedModelInfo>;
}

type Item = Record<string, any>;

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const validId = (id: unknown): id is string => typeof id === "string" && !!id.trim() && !/\p{Cc}/u.test(id);
const textModel = (m: Item) => m.modalities?.input?.includes("text") && m.modalities?.output?.includes("text");

function describe(id: string, m: Item): ReportedModelInfo {
  const info: ReportedModelInfo = { id, vision: m.modalities.input.includes("image") };
  const contextWindow = positive(m.limit?.context);
  const maxOutputTokens = positive(m.limit?.output);
  if (contextWindow) info.contextWindow = contextWindow;
  if (maxOutputTokens) info.maxOutputTokens = maxOutputTokens;
  return info;
}

function mode<T>(values: T[]): T | undefined {
  const counts = new Map<T, number>();
  let best: T | undefined;
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (best === undefined || n > counts.get(best)!) best = v;
  }
  return best;
}

export function parseModelsDev(raw: unknown, fetchedAt: number): ModelsDevSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("models.dev 格式错误");
  const plans: Record<string, ReportedModelInfo[]> = {};
  const seen = new Map<string, ReportedModelInfo[]>();
  for (const [providerKey, entry] of Object.entries(raw as Record<string, Item>)) {
    const dated: { info: ReportedModelInfo; date: string }[] = [];
    for (const m of Object.values((entry?.models ?? {}) as Record<string, Item>)) {
      if (!validId(m?.id) || !textModel(m) || m.status === "deprecated") continue;
      const info = describe(m.id, m);
      const key = m.id.toLowerCase();
      seen.set(key, [...(seen.get(key) ?? []), info]);
      if (m.tool_call === true) dated.push({ info, date: typeof m.release_date === "string" ? m.release_date : "" });
    }
    plans[providerKey] = dated.sort((a, b) => b.date.localeCompare(a.date)).map((d) => d.info);
  }
  const models: Record<string, ReportedModelInfo> = {};
  for (const [key, infos] of seen) {
    const merged: ReportedModelInfo = { id: infos[0]!.id };
    const contextWindow = mode(infos.map((i) => i.contextWindow).filter((v) => v !== undefined));
    const maxOutputTokens = mode(infos.map((i) => i.maxOutputTokens).filter((v) => v !== undefined));
    if (contextWindow) merged.contextWindow = contextWindow;
    if (maxOutputTokens) merged.maxOutputTokens = maxOutputTokens;
    merged.vision = infos.filter((i) => i.vision).length * 2 > infos.length;
    models[key] = merged;
  }
  // 只保留套餐目录,全量 provider 清单不落盘。
  const planOnly = Object.fromEntries(Object.entries(plans).filter(([k]) => /plan/i.test(k)));
  return { format: SNAPSHOT_FORMAT, fetchedAt, plans: planOnly, models };
}

async function readCache(file: string): Promise<ModelsDevSnapshot | null> {
  try {
    const snap = JSON.parse(await fs.readFile(file, "utf8")) as ModelsDevSnapshot;
    return snap?.format === SNAPSHOT_FORMAT && typeof snap.fetchedAt === "number" && snap.plans && snap.models ? snap : null;
  } catch {
    return null;
  }
}

async function writeCache(file: string, snap: ModelsDevSnapshot): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(snap), { flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * 带磁盘缓存与并发去重的 models.dev 来源。get():缓存新鲜直接返回;
 * 过期或缺失则下载,失败时退回旧缓存(没有就是 null)。
 */
export function createModelsDevSource(opts: {
  cacheFile: string;
  /** 安装包内置快照;磁盘缓存缺失或比它旧时用它。 */
  seed?: ModelsDevSnapshot | null;
  fetchImpl?: typeof fetch;
  maxAgeMs?: number;
  now?: () => number;
}): { get(): Promise<ModelsDevSnapshot | null> } {
  const { cacheFile, fetchImpl = fetch, maxAgeMs = MODELS_DEV_MAX_AGE_MS, now = Date.now } = opts;
  const seed = opts.seed?.format === SNAPSHOT_FORMAT ? opts.seed : null;
  let current: ModelsDevSnapshot | null = null;
  let pending: Promise<ModelsDevSnapshot | null> | undefined;
  let nextAttempt = 0; // 下载失败后退避,离线时不反复下 6.6MB
  const fresh = (snap: ModelsDevSnapshot | null) => !!snap && now() - snap.fetchedAt < maxAgeMs;
  const refresh = async (): Promise<ModelsDevSnapshot | null> => {
    if (!current) {
      const cached = await readCache(cacheFile);
      current = cached && (!seed || cached.fetchedAt >= seed.fetchedAt) ? cached : seed;
    }
    if (fresh(current) || now() < nextAttempt) return current;
    try {
      const res = await fetchImpl(MODELS_DEV_URL, { signal: AbortSignal.timeout(20_000), credentials: "omit" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      current = parseModelsDev(await res.json(), now());
      await writeCache(cacheFile, current).catch(() => {});
    } catch {
      nextAttempt = now() + RETRY_AFTER_MS; // 离线/格式错误:沿用旧缓存
    }
    return current;
  };
  return {
    get() {
      if (fresh(current)) return Promise.resolve(current);
      pending ??= refresh().finally(() => { pending = undefined; });
      return pending;
    },
  };
}
