import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MODELS_DEV_URL, SNAPSHOT_FORMAT, createModelsDevSource, parseModelsDev } from "./models_dev.js";
import { MODELS_DEV_SEED } from "../data/models_dev_seed.js";

const chat = { tool_call: true, modalities: { input: ["text"], output: ["text"] } };
const raw = {
  "zhipuai-coding-plan": { models: {
    a: { ...chat, id: "glm-5.3", release_date: "2026-08-14", limit: { context: 1_000_000, output: 131_072 } },
    b: { ...chat, id: "glm-5.4", release_date: "2026-11-23", limit: { context: 1_000_000, output: 131_072 }, modalities: { input: ["text", "image"], output: ["text"] } },
    c: { ...chat, id: "no-tools", tool_call: false },
    d: { ...chat, id: "image-gen", modalities: { input: ["text"], output: ["image"] } },
    e: { ...chat, id: "glm-4.5", status: "deprecated", release_date: "2025-07-28" },
  } },
  zhipuai: { models: { a: { ...chat, id: "glm-5.1", limit: { context: 200_000 } } } },
  reseller1: { models: { a: { ...chat, id: "GLM-5.1", limit: { context: 200_000, output: 131_072 } } } },
  reseller2: { models: { a: { ...chat, id: "glm-5.1", limit: { context: 128_000 } } } },
};

describe("parseModelsDev", () => {
  it("套餐清单只取能调工具、文本进出的模型,新到旧;非套餐 provider 不保留清单", () => {
    const snap = parseModelsDev(raw, 42);
    expect(snap.fetchedAt).toBe(42);
    expect(Object.keys(snap.plans)).toEqual(["zhipuai-coding-plan"]);
    expect(snap.plans["zhipuai-coding-plan"]).toEqual([
      { id: "glm-5.4", vision: true, contextWindow: 1_000_000, maxOutputTokens: 131_072 },
      { id: "glm-5.3", vision: false, contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    ]);
  });

  it("全局索引按小写 ID 合并各渠道,窗口/输出取众数", () => {
    const snap = parseModelsDev(raw, 0);
    expect(snap.models["glm-5.1"]).toEqual({ id: "glm-5.1", contextWindow: 200_000, maxOutputTokens: 131_072, vision: false });
    expect(snap.models["image-gen"]).toBeUndefined();
  });

  it("标为 deprecated 的模型既不进套餐清单也不进索引", () => {
    const snap = parseModelsDev(raw, 0);
    expect(snap.plans["zhipuai-coding-plan"]!.map((m) => m.id)).not.toContain("glm-4.5");
    expect(snap.models["glm-4.5"]).toBeUndefined();
    expect(snap.format).toBe(SNAPSHOT_FORMAT);
  });

  it("格式错误直接抛", () => {
    expect(() => parseModelsDev([], 0)).toThrow();
  });
});

describe("createModelsDevSource", () => {
  const tempCache = () => path.join(mkdtempSync(path.join(os.tmpdir(), "models-dev-")), "cache.json");

  it("下载一次后写盘;并发请求去重;不带凭证", async () => {
    const cacheFile = tempCache();
    const fetchImpl = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(url).toBe(MODELS_DEV_URL);
      expect(init?.credentials).toBe("omit");
      expect(init?.headers).toBeUndefined();
      return Response.json(raw);
    });
    const source = createModelsDevSource({ cacheFile, fetchImpl, now: () => 1000 });
    const [a, b] = await Promise.all([source.get(), source.get()]);
    expect(a).toBe(b);
    expect(a?.plans["zhipuai-coding-plan"]?.[0]?.id).toBe("glm-5.4");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(cacheFile, "utf8")).fetchedAt).toBe(1000);
  });

  it("磁盘缓存新鲜则不下载;过期则重新下载", async () => {
    const cacheFile = tempCache();
    writeFileSync(cacheFile, JSON.stringify(parseModelsDev(raw, 0)));
    const fetchImpl = vi.fn(async () => Response.json({}));
    let now = 1000;
    const source = createModelsDevSource({ cacheFile, fetchImpl, maxAgeMs: 5000, now: () => now });
    expect((await source.get())?.fetchedAt).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    now = 10_000;
    expect((await source.get())?.fetchedAt).toBe(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("下载失败沿用旧缓存,并退避一段时间不再重试", async () => {
    const cacheFile = tempCache();
    writeFileSync(cacheFile, JSON.stringify(parseModelsDev(raw, 0)));
    const fetchImpl = vi.fn(async () => { throw new TypeError("offline"); });
    let now = 1_000_000;
    const source = createModelsDevSource({ cacheFile, fetchImpl, maxAgeMs: 1, now: () => now });
    expect((await source.get())?.fetchedAt).toBe(0);
    expect((await source.get())?.fetchedAt).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 11 * 60_000;
    await source.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("没有缓存又下载失败 → null", async () => {
    const source = createModelsDevSource({ cacheFile: tempCache(), fetchImpl: async () => new Response(null, { status: 503 }) });
    expect(await source.get()).toBeNull();
  });

  it("没有磁盘缓存时用内置快照;离线也能查到", async () => {
    const seed = parseModelsDev(raw, 500);
    const source = createModelsDevSource({ cacheFile: tempCache(), seed, maxAgeMs: 1, fetchImpl: async () => { throw new TypeError("offline"); } });
    expect(await source.get()).toBe(seed);
  });

  it("磁盘缓存比快照新则用缓存,比快照旧或格式过时则用快照", async () => {
    const seed = parseModelsDev(raw, 500);
    const offline = async () => { throw new TypeError("offline"); };
    const newer = tempCache();
    writeFileSync(newer, JSON.stringify(parseModelsDev(raw, 900)));
    expect((await createModelsDevSource({ cacheFile: newer, seed, maxAgeMs: 1, fetchImpl: offline }).get())?.fetchedAt).toBe(900);
    const older = tempCache();
    writeFileSync(older, JSON.stringify(parseModelsDev(raw, 100)));
    expect((await createModelsDevSource({ cacheFile: older, seed, maxAgeMs: 1, fetchImpl: offline }).get())?.fetchedAt).toBe(500);
    const legacy = tempCache();
    writeFileSync(legacy, JSON.stringify({ ...parseModelsDev(raw, 900), format: SNAPSHOT_FORMAT - 1 }));
    expect((await createModelsDevSource({ cacheFile: legacy, seed, maxAgeMs: 1, fetchImpl: offline }).get())?.fetchedAt).toBe(500);
  });

  it("仓库里的内置快照格式有效,且含火山/智谱套餐清单", () => {
    expect(MODELS_DEV_SEED.format).toBe(SNAPSHOT_FORMAT);
    expect(MODELS_DEV_SEED.plans["volcengine-coding-plan"]?.length).toBeGreaterThan(0);
    expect(MODELS_DEV_SEED.plans["zhipuai-coding-plan"]?.length).toBeGreaterThan(0);
  });
});
