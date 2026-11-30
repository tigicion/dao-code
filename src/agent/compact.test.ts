import { describe, it, expect } from "vitest";
import {
  estimateTokens, compactMessages, hardTruncate, selectTail, prepareSummaryInput,
  createCompactor, compactThreshold, SUMMARY_MARK,
} from "./compact.js";
import type { ChatMessage } from "../client/types.js";

const sys: ChatMessage = { role: "system", content: "SYS" };
const user = (t: string): ChatMessage => ({ role: "user", content: t });
const asst = (t: string): ChatMessage => ({ role: "assistant", content: t });
const call = (id: string): ChatMessage => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "Read", arguments: "{}" } }] });
const tool = (id: string, content: string): ChatMessage => ({ role: "tool", tool_call_id: id, content });
const text = (m: ChatMessage) => (typeof m.content === "string" ? m.content : "");
const overflow = () => new Error("maximum context length exceeded");
const isOverflow = (e: unknown) => /context length/.test(String(e));

describe("estimateTokens", () => {
  it("中文约 1 字 1 token,英文约 4 字符 1 token", () => {
    expect(estimateTokens([user("中".repeat(1000))])).toBe(1000);
    expect(estimateTokens([user("a".repeat(1000))])).toBe(250);
  });
  it("随内容增长,并计入 tool_calls 参数", () => {
    expect(estimateTokens([user("abcdef")])).toBeGreaterThan(estimateTokens([user("abc")]));
    expect(estimateTokens([call("x")])).toBeGreaterThan(0);
  });
});

describe("compactThreshold", () => {
  it("窗口 − min(输出上限,20k) − 13k", () => {
    expect(compactThreshold(128_000, 8_000)).toBe(107_000);
    expect(compactThreshold(1_000_000, 384_000)).toBe(967_000);
  });
  it("小窗口不低于一半", () => {
    expect(compactThreshold(32_000, 32_000)).toBe(16_000);
  });
});

describe("selectTail", () => {
  it("从末尾往前累计到预算", () => {
    const rest = [user("x".repeat(400)), asst("y".repeat(400)), user("z".repeat(40))];
    // 约 100/100/10 tok;预算 150 → 装下最后两条
    expect(selectTail(rest, 0, 150)).toBe(1);
    expect(selectTail(rest, 0, 10_000)).toBe(0);
  });
  it("切点不落在 tool 消息上:工具结果不和它的调用拆开", () => {
    const rest = [user("u"), call("a"), tool("a", "r".repeat(400)), tool("a", "s"), asst("done")];
    const i = selectTail(rest, 0, 5);
    expect(rest[i]?.role).not.toBe("tool");
    expect(i).toBe(4);
  });
  it("不越过 minIndex(旧摘要不进尾巴)", () => {
    const rest = [user(`${SUMMARY_MARK}]旧`), user("a"), asst("b")];
    expect(selectTail(rest, 1, 10_000)).toBe(1);
  });
});

describe("prepareSummaryInput", () => {
  it("工具结果截到 2000 字符,图片换成 [image]", () => {
    const out = prepareSummaryInput([
      tool("a", "x".repeat(5000)),
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }, { type: "text", text: "看图" }] },
    ]);
    expect(text(out[0]!).length).toBeLessThan(2100);
    expect(text(out[0]!)).toContain("已截断 3000 字符");
    expect(JSON.stringify(out[1]!.content)).toContain("[image]");
    expect(JSON.stringify(out[1]!.content)).not.toContain("data:");
  });
});

describe("compactMessages", () => {
  it("结构 = [system, 摘要(user,含任务清单), ...近期原文尾巴]", async () => {
    const msgs = [sys, user("u1"), asst("a1"), user("u2"), asst("最近的回答")];
    const out = await compactMessages(msgs, { summarize: async () => "S", tailTokens: 5, pinned: "☐ 任务A" });
    expect(out[0]).toBe(sys);
    expect(out[1]!.role).toBe("user");
    expect(text(out[1]!)).toContain(SUMMARY_MARK);
    expect(text(out[1]!)).toContain("S");
    expect(text(out[1]!)).toContain("任务A");
    expect(out.slice(2)).toEqual([asst("最近的回答")]);
  });

  it("迭代重摘要:旧摘要作为输入,产出一份新摘要,不再追加拼接", async () => {
    const prior = user(`${SUMMARY_MARK}]\n旧摘要:做了A`);
    let input: ChatMessage[] = [];
    const out = await compactMessages([sys, prior, user("新"), asst("n")], {
      summarize: async (m) => { input = m; return "合并后的新摘要"; }, tailTokens: 0,
    });
    expect(input.map(text).join("|")).toContain("旧摘要:做了A");
    expect(text(out[1]!)).toContain("合并后的新摘要");
    expect(text(out[1]!)).not.toContain("旧摘要:做了A");
    expect(out).toHaveLength(2);
  });

  it("兼容旧格式:system 角色的旧摘要与任务清单都被识别,不进尾巴也不重复", async () => {
    const msgs: ChatMessage[] = [sys, { role: "system", content: "[早期对话摘要——xx]\n旧" }, { role: "system", content: "[当前任务清单(请据此继续,勿偏离)]\n☐ X" }, user("a"), asst("b")];
    let input: ChatMessage[] = [];
    const out = await compactMessages(msgs, { summarize: async (m) => { input = m; return "S"; }, tailTokens: 0 });
    expect(input.map(text).join("|")).toContain("旧");
    expect(out).toHaveLength(2);
  });

  it("没有可摘要的内容 → 原样返回同一数组", async () => {
    const msgs = [sys, user("a")];
    expect(await compactMessages(msgs, { summarize: async () => "S", tailTokens: 10_000 })).toBe(msgs);
  });

  it("摘要请求本身超限 → 丢掉最老一段重试,切点不落在 tool 上", async () => {
    const msgs = [sys, user("u1"), call("a"), tool("a", "r"), user("u2"), asst("a2"), user("u3"), asst("a3"), user("u4"), asst("a4")];
    const seen: ChatMessage[][] = [];
    const out = await compactMessages(msgs, {
      tailTokens: 0, isOverflow,
      summarize: async (m) => { seen.push(m); if (seen.length < 3) throw overflow(); return "S"; },
    });
    expect(seen).toHaveLength(3);
    expect(seen[2]!.length).toBeLessThan(seen[0]!.length);
    for (const m of seen) expect(m[1]!.role).not.toBe("tool");
    expect(text(seen[2]![1]!)).toContain("更早的对话过长已省略");
    expect(text(out[1]!)).toContain("S");
  });

  it("非超限错误直接抛出", async () => {
    await expect(compactMessages([sys, user("a"), asst("b")], { tailTokens: 0, isOverflow, summarize: async () => { throw new Error("down"); } })).rejects.toThrow("down");
  });
});

describe("hardTruncate", () => {
  it("保留 system、旧摘要、任务清单与近期尾巴", () => {
    const msgs = [sys, user(`${SUMMARY_MARK}]\n旧摘要`), user("老"), asst("老答"), user("近"), asst("近答")];
    const out = hardTruncate(msgs, 2, "☐ X");
    expect(out[0]).toBe(sys);
    expect(text(out[1]!)).toContain("旧摘要");
    expect(text(out[1]!)).toContain("☐ X");
    expect(text(out[1]!)).toContain("已截断");
    expect(out.slice(2)).toEqual([asst("近答")]);
  });
});

describe("createCompactor 失败策略", () => {
  const msgs = [sys, user("a"), asst("b"), user("c"), asst("d")];
  const base = { tailTokens: () => 0, pinned: () => undefined, isOverflow };

  it("压力:失败保持原样,连续 3 次后停用,成功清零", async () => {
    let fail = true;
    const c = createCompactor({ ...base, summarize: async () => { if (fail) throw new Error("down"); return "S"; } });
    expect((await c.compact(msgs, "pressure")).status).toBe("failed");
    expect((await c.compact(msgs, "pressure")).messages).toBe(msgs);
    fail = false;
    expect((await c.compact(msgs, "pressure")).status).toBe("compacted");
    fail = true;
    for (let i = 0; i < 3; i++) await c.compact(msgs, "pressure");
    expect((await c.compact(msgs, "pressure")).status).toBe("disabled");
  });

  it("溢出:摘要失败 → 硬截断(不丢尾巴)", async () => {
    const c = createCompactor({ ...base, tailTokens: () => 1, summarize: async () => { throw new Error("down"); } });
    const r = await c.compact(msgs, "overflow");
    expect(r.status).toBe("truncated");
    expect(r.messages.at(-1)).toEqual(asst("d"));
  });

  it("手动:失败抛出,不计入自动停用", async () => {
    const c = createCompactor({ ...base, summarize: async () => { throw new Error("down"); } });
    await expect(c.compact(msgs, "manual")).rejects.toThrow("down");
  });

  it("尾巴装下全部内容时:自动压缩不留尾巴整段摘要;手动则跳过", async () => {
    const c = createCompactor({ ...base, tailTokens: () => 10_000, summarize: async () => "S" });
    const r = await c.compact(msgs, "pressure");
    expect(r.status).toBe("compacted");
    expect(r.messages).toHaveLength(2);
    expect((await c.compact(msgs, "manual")).status).toBe("skipped");
  });
  it("只有 system → skipped", async () => {
    const c = createCompactor({ ...base, summarize: async () => "S" });
    expect((await c.compact([sys], "pressure")).status).toBe("skipped");
  });
});
