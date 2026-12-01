import { describe, it, expect, beforeEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, unlinkSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSessionStore, loadState, findResumable, listSessions, loadMeta, resumeFailure } from "./log.js";
import { setLang } from "../i18n/i18n.js";
import type { ChatMessage } from "../client/types.js";

let base: string;
beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "dao-sess-"));
});

const msgs = (): ChatMessage[] => [
  { role: "system", content: "S" },
  { role: "user", content: "hi" },
  { role: "assistant", content: "yo" },
];
const stateInput = (cwd = "/w") => ({
  cwd,
  model: "deepseek-v4-pro",
  messages: msgs(),
  usage: { promptTokens: 1, completionTokens: 2, cacheHitTokens: 0, cacheMissTokens: 1 },
});

describe("SessionStore", () => {
  it("save failure is visible and leaves the prior snapshot intact", () => {
    const store = createSessionStore(base);
    store.saveState(stateInput());
    chmodSync(store.dir, 0o500); // 目录不可写:临时文件建不出来
    try { expect(() => store.saveState({ ...stateInput(), backgroundWait: true })).toThrow(); } finally { chmodSync(store.dir, 0o700); }
    expect(loadState(base, store.id)?.backgroundWait).toBeUndefined();
    expect(loadState(base, store.id)?.messages).toEqual(msgs());
  });
  it("state.json 写入中断(残留 .tmp)时读到上一份完整快照", () => {
    const s = createSessionStore(base);
    s.saveState(stateInput("/w"));
    writeFileSync(path.join(s.dir, "state.json.tmp"), '{"id":"half-writ'); // 崩溃时写了一半的临时文件
    expect(loadState(base, s.id)?.messages).toEqual(msgs());
    expect(findResumable(base, "/w")?.id).toBe(s.id);
    s.saveState({ ...stateInput("/w"), title: "下一份" }); // 残留 .tmp 不妨碍后续写入
    expect(loadState(base, s.id)?.title).toBe("下一份");
  });
  it("只有 session.db、没有 state.json 的旧会话:读不到状态,并给出无法续写的原因", () => {
    setLang("zh");
    try {
      mkdirSync(path.join(base, "old"));
      writeFileSync(path.join(base, "old", "session.db"), "sqlite");
      expect(loadState(base, "old")).toBeNull();
      expect(resumeFailure(base, "old")).toMatch(/old.*state\.json.*无法续写/);
      expect(resumeFailure(base, "nope")).toContain("未找到会话 nope");
    } finally { setLang("en"); }
  });
  it("state.json 存在但解析不了:提示文件损坏,而不是未找到", () => {
    setLang("zh");
    try {
      mkdirSync(path.join(base, "bad"));
      writeFileSync(path.join(base, "bad", "state.json"), "{\"id\":");
      writeFileSync(path.join(base, "bad", "session.db"), "sqlite");
      expect(loadState(base, "bad")).toBeNull();
      expect(resumeFailure(base, "bad")).toMatch(/bad.*state\.json.*无法解析/);
      setLang("en");
      expect(resumeFailure(base, "bad")).toMatch(/cannot be parsed/);
    } finally { setLang("en"); }
  });
  it("旧会话 state.json 里残留 mode:'plan' 仍能载入,消息完整", () => {
    const store = createSessionStore(base);
    store.saveState({ ...stateInput(), mode: "plan" } as never);
    const st = loadState(base, store.id)!;
    expect(st.messages).toEqual(msgs());
    expect(st.model).toBe("deepseek-v4-pro");
  });
  it("append 事件写入 events.jsonl(逐行 JSON)", () => {
    const s = createSessionStore(base);
    s.append({ t: "user", text: "你好" });
    s.append({ t: "turn_end" });
    const lines = readFileSync(path.join(s.dir, "events.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).t).toBe("user");
    expect(JSON.parse(lines[0]!).ts).toBeTypeOf("number");
  });

  it("saveState 写 state.json,done 默认 false;markDone 置 true", () => {
    const s = createSessionStore(base);
    s.saveState(stateInput());
    let st = loadState(base, s.id)!;
    expect(st.done).toBe(false);
    expect(st.messages).toHaveLength(3);
    s.markDone();
    st = loadState(base, s.id)!;
    expect(st.done).toBe(true);
  });

  it("findResumable:返回未完成、同 cwd、有用户轮的最近会话;done 的排除", () => {
    const a = createSessionStore(base);
    a.saveState(stateInput("/w"));
    const b = createSessionStore(base);
    b.saveState(stateInput("/w"));
    b.markDone();
    const r = findResumable(base, "/w");
    expect(r?.id).toBe(a.id);
    expect(findResumable(base, "/other")).toBeNull();
  });

  it("空目录 findResumable 返回 null", () => {
    expect(findResumable(path.join(base, "nope"), "/w")).toBeNull();
  });

  it("P3-29 Lite-Log:saveState 写 meta.json,listSessions 只读 meta(不含 messages)", () => {
    const s = createSessionStore(base);
    s.saveState({ ...stateInput("/w"), title: "重构记忆" });
    const meta = loadMeta(base, s.id)!;
    expect(meta.title).toBe("重构记忆");
    expect(meta.userMessageCount).toBe(1);
    expect(meta.messageCount).toBe(3);
    expect((meta as any).messages).toBeUndefined(); // meta 不含正文
    const list = listSessions(base, "/w");
    expect(list.map((m) => m.id)).toContain(s.id);
    expect(listSessions(base, "/other")).toEqual([]); // 按 cwd 过滤
  });

  it("P3-29 listSessions 收齐本工作区会话且按 updatedAt 降序", () => {
    const a = createSessionStore(base); a.saveState(stateInput("/w"));
    const b = createSessionStore(base); b.saveState(stateInput("/w"));
    const list = listSessions(base, "/w");
    expect(list.map((m) => m.id).sort()).toEqual([a.id, b.id].sort()); // 两个都在
    for (let i = 1; i < list.length; i++) expect(list[i - 1]!.updatedAt).toBeGreaterThanOrEqual(list[i]!.updatedAt); // 降序不变式
  });

  it("saveState 派生首条用户消息摘录到 meta.summary,帮 /resume 列表辨认会话内容", () => {
    const s = createSessionStore(base);
    s.saveState(stateInput("/w")); // stateInput 里首条用户消息是 "hi"
    const meta = loadMeta(base, s.id)!;
    expect(meta.summary).toBe("hi");
  });

  it("首条任务摘录经过持久保存和对话压缩仍保留,清空后允许下一条任务重新命名", () => {
    const s = createSessionStore(base);
    {
      s.saveState({ ...stateInput(base), title: "手动标题", taskTitle: "修复登录" });
      s.saveState({ ...stateInput(base), title: "手动标题", taskTitle: "修复登录", messages: [{ role: "user", content: "继续压缩后的任务" }] });
      expect(loadState(base, s.id)?.taskTitle).toBe("修复登录");
      expect(loadMeta(base, s.id)?.summary).toBe("修复登录");
      expect(loadState(base, s.id)?.title).toBe("手动标题");
      s.saveState({ ...stateInput(base), title: "手动标题", taskTitle: undefined, messages: [] });
      expect(loadState(base, s.id)?.taskTitle).toBeUndefined();
      expect(loadMeta(base, s.id)?.summary).toBeUndefined();
      s.saveState({ ...stateInput(base), title: "手动标题", taskTitle: "整理索引" });
      expect(loadMeta(base, s.id)?.summary).toBe("整理索引");
    }
  });

  it("首条用户消息超长时摘录截断到 60 字符并加省略号,单行(换行/多空格压成单空格)", () => {
    const s = createSessionStore(base);
    const long = "a".repeat(80);
    s.saveState({ ...stateInput("/w"), messages: [{ role: "user", content: `first\nline  two ${long}` }] });
    const meta = loadMeta(base, s.id)!;
    expect(meta.summary!.length).toBe(61); // 60 + "…"
    expect(meta.summary).not.toContain("\n");
    expect(meta.summary!.endsWith("…")).toBe(true);
  });

  it("多模态首条用户消息(content 是 ContentPart[])跳过,summary 为 undefined 而非报错", () => {
    const s = createSessionStore(base);
    s.saveState({ ...stateInput("/w"), messages: [{ role: "user", content: [{ type: "text", text: "图片消息" }] }] });
    const meta = loadMeta(base, s.id)!;
    expect(meta.summary).toBeUndefined();
  });

  it("loadMeta 回退路径(老会话无 meta.json,从 state.json 补算)也派生 summary", () => {
    const s = createSessionStore(base);
    s.saveState(stateInput("/w"));
    unlinkSync(path.join(base, s.id, "meta.json")); // 模拟老会话缺 meta.json
    const meta = loadMeta(base, s.id)!;
    expect(meta.summary).toBe("hi");
  });
});
