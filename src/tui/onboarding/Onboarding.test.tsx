import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "ink-testing-library";
import { Onboarding } from "./Onboarding.js";
import { setLang } from "../../i18n/i18n.js";

const ENTER = "\r";
// 完整套件并发跑时 CPU 竞争会拉长 React 状态更新周期,固定 40ms delay 不够。
// 用 100ms 延迟 + waitFor 轮询兜底,确保 spy 被调用后再断言。
const delay = (ms = 100) => new Promise((r) => setTimeout(r, ms));
const waitForCall = (spy: ReturnType<typeof vi.fn>, timeout = 10000) =>
  vi.waitFor(() => { if (spy.mock.calls.length === 0) throw new Error("not called yet"); }, { timeout });
beforeEach(() => setLang("en"));

const welcome = {
  info: { model: "deepseek-v4-pro", thinking: "max", cwd: "/x", version: "0.2.0", branch: "main" },
  caps: { tier: "none" as const, isTTY: true, columns: 80 }, bg: "dark" as const, maxim: { text: "上善若水", chapter: 8 },
};

function deps(over = {}) {
  return {
    welcome, detectedLang: "en" as const,
    prepareAccount: vi.fn(async () => ({ ok: true, model: "new-model" } as const)),
    fetchModels: vi.fn(async () => ["model-a", "model-b"]),
    validate: vi.fn(async () => ({ ok: true } as const)),
    persist: vi.fn(async (provider, meta, key) => ({ resolved: { key, provider, baseUrl: meta.baseUrl, model: meta.model, source: "profile:default" } })),
    writeLang: vi.fn(async () => {}), trustCurrent: vi.fn(async () => {}), workspaceRoot: "/x",
    ...over,
  };
}

describe("Onboarding state machine", () => {
  it("starts at provider, saves the discovered model and asks for directory trust", async () => {
    const onFinish = vi.fn(); const d = deps();
    const { stdin, lastFrame } = render(<Onboarding {...d} onFinish={onFinish} />);
    expect(lastFrame()).toContain("DAO CODE");         // banner 在
    expect(lastFrame()).not.toContain("快速开始");      // 页脚不显
    expect(lastFrame()).toContain("Select model provider");
    stdin.write(ENTER); await delay();                  // provider=deepseek(默认)
    stdin.write("sk-x"); await delay(); stdin.write(ENTER); await delay(200); // key 校验通过
    stdin.write("y"); await delay();                    // 信任
    await waitForCall(d.writeLang);
    expect(d.writeLang).toHaveBeenCalledWith("en");
    expect(d.trustCurrent).toHaveBeenCalled();
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ lang: "en", trusted: true }));
    expect(onFinish.mock.calls[0]?.[0].resolved.key).toBe("sk-x");
    expect(onFinish.mock.calls[0]?.[0].resolved.model).toBe("new-model");
  }, 30000);
  it("persist rejecting → shows error + onFinish(null) (no hang)", async () => {
    const onFinish = vi.fn();
    const d = deps({ persist: vi.fn(async () => { throw new Error("disk full"); }) });
    const { stdin, lastFrame } = render(<Onboarding {...d} onFinish={onFinish} />);
    stdin.write(ENTER); await delay();                  // provider
    stdin.write("sk-x"); await delay(); stdin.write(ENTER); await delay(200); // key 校验通过 → persist 抛错
    await waitForCall(onFinish);
    expect(onFinish).toHaveBeenCalledWith(null);        // 不冻屏:干净退出
    expect(lastFrame()).toContain("disk full");         // 朱砂错误行可见
  }, 30000);
  it("finishTrust rejecting (writeLang) → shows error + onFinish(null)", async () => {
    const onFinish = vi.fn();
    const d = deps({ writeLang: vi.fn(async () => { throw new Error("lang write failed"); }) });
    const { stdin, lastFrame } = render(<Onboarding {...d} onFinish={onFinish} />);
    stdin.write(ENTER); await delay();
    stdin.write("sk-x"); await delay(); stdin.write(ENTER); await delay(200);
    stdin.write("y"); await delay();                    // 信任 → finishTrust → writeLang 抛错
    await waitForCall(onFinish);
    expect(onFinish).toHaveBeenCalledWith(null);
    expect(lastFrame()).toContain("lang write failed");
  }, 30000);
  it("aborts (null) on empty key", async () => {
    const onFinish = vi.fn(); const d = deps();
    const { stdin } = render(<Onboarding {...d} onFinish={onFinish} />);
    stdin.write(ENTER); await delay();
    stdin.write(ENTER); await delay();                  // 空 key → 放弃
    await waitForCall(onFinish);
    expect(onFinish).toHaveBeenCalledWith(null);
  }, 30000);
  it("offers language selection before entering a key", async () => {
    const d = deps();
    const { stdin, lastFrame } = render(<Onboarding {...d} onFinish={vi.fn()} />);
    stdin.write("\t"); await delay();
    expect(lastFrame()).toContain("Select language");
    stdin.write("\x1b[A"); await delay(); stdin.write(ENTER); await delay();
    expect(lastFrame()).toContain("选择模型来源");
  });

  it.each([
    { models: ["model-a", "model-b"], expected: "model-b" },
    { models: ["only-model"], expected: "only-model" },
    { models: [], expected: "manual-model" },
  ])("validates a custom gateway model and persists it ($expected)", async ({ models, expected }) => {
    const d = deps({ fetchModels: vi.fn(async () => models) });
    const { stdin, lastFrame } = render(<Onboarding {...d} onFinish={vi.fn()} />);
    stdin.write("\x1b[A"); await delay(); stdin.write(ENTER); await delay(); // 上箭头环绕至自定义网关
    stdin.write("https://gateway.test/v1/"); await delay(); stdin.write(ENTER); await delay();
    stdin.write("private-key"); await delay();
    expect(lastFrame()).not.toContain("private-key");
    stdin.write(ENTER); await delay();
    if (models.length > 1) { stdin.write("\x1b[B"); await delay(); stdin.write(ENTER); }
    else if (models.length === 0) { stdin.write(expected); await delay(); stdin.write(ENTER); }
    await waitForCall(d.persist);
    const target = { baseUrl: "https://gateway.test/v1", provider: "deepseek", key: "private-key" };
    expect(d.fetchModels).toHaveBeenCalledWith(target);
    expect(d.validate).toHaveBeenCalledWith({ ...target, model: expected });
    expect(d.persist).toHaveBeenCalledWith("deepseek", { baseUrl: target.baseUrl, model: expected }, target.key);
    expect(lastFrame()).not.toContain("private-key");
  }, 30000);
});
