import { describe, it, expect } from "vitest";
import { PROBE_TIMEOUT_MS, probeModel } from "./validate_key.js";
import { DEFAULTS } from "./profiles.js";

const fetchReturning = (response: Response | Error) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
  return { impl, calls };
};

describe("probeModel", () => {
  it("用选中模型发一发 max_tokens:1 的 chat 请求,尾斜杠不影响路径", async () => {
    const { impl, calls } = fetchReturning(new Response(null, { status: 200 }));
    const r = await probeModel({ baseUrl: "http://llm-gw.jd.local/v1/", key: "gw-x", model: "GLM-5.3-joybuilder" }, impl);
    expect(r).toEqual({ ok: true });
    expect(calls[0]!.url).toBe("http://llm-gw.jd.local/v1/chat/completions");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(new Headers(calls[0]!.init?.headers).get("Authorization")).toBe("Bearer gw-x");
    expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({ model: "GLM-5.3-joybuilder", max_tokens: 1 });
  });

  it("官方 GPT-6 用 Responses 探针,不发旧参数", async () => {
    let body: any;
    const fakeFetch = (async (url, init) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      body = JSON.parse(String(init?.body));
      return Response.json({ status: "completed", output: [] });
    }) as typeof fetch;
    expect(await probeModel({ baseUrl: DEFAULTS.openai.baseUrl, key: "test", model: "gpt-6.1-sol" }, fakeFetch)).toEqual({ ok: true });
    expect(body.max_output_tokens).toBe(16);
    expect(body).not.toHaveProperty("max_tokens");
  });

  it.each([
    [401, { ok: false, reason: "invalid" }],
    [403, { ok: false, reason: "invalid" }],
    [400, { ok: false, reason: "http", status: 400 }], // 京东网关未授权模型(4012)走 HTTP 400
    [500, { ok: false, reason: "http", status: 500 }],
  ])("HTTP %i 映射为对应失败原因", async (status, expected) => {
    const { impl } = fetchReturning(new Response(null, { status }));
    expect(await probeModel({ baseUrl: DEFAULTS.zhipu.baseUrl, key: "k", model: "glm-5.3" }, impl)).toEqual(expected);
  });

  it("请求抛错 → unreachable", async () => {
    const { impl } = fetchReturning(new Error("ENOTFOUND"));
    expect(await probeModel({ baseUrl: DEFAULTS.qianfan.baseUrl, key: "k", model: "deepseek-v4-pro" }, impl)).toEqual({ ok: false, reason: "unreachable" });
  });

  it("超时 → timeout(慢网关不误报为网络不通),且超时给足 30s", async () => {
    const { impl, calls } = fetchReturning(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(await probeModel({ baseUrl: "http://llm-gw.jd.local/v1", key: "k", model: "GLM-5.3" }, impl)).toEqual({ ok: false, reason: "timeout" });
    expect(PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(calls).toHaveLength(1);
  });
});
