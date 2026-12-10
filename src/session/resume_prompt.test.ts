import { describe, it, expect } from "vitest";
import { withCurrentSystemPrompt } from "./resume_prompt.js";
import type { ChatMessage } from "../client/types.js";

describe("withCurrentSystemPrompt", () => {
  it("续写时把旧 system 消息换成当前系统提示,其余不变", () => {
    const old: ChatMessage[] = [
      { role: "system", content: "OLD 用 MemoryWrite" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ];
    const out = withCurrentSystemPrompt(old, "NEW");
    expect(out[0]).toEqual({ role: "system", content: "NEW" });
    expect(out.slice(1)).toEqual(old.slice(1));
    expect(old[0]!.content).toBe("OLD 用 MemoryWrite"); // 不改入参
  });
  it("首条不是 system 时在最前补上", () => {
    const out = withCurrentSystemPrompt([{ role: "user", content: "hi" }], "NEW");
    expect(out).toEqual([{ role: "system", content: "NEW" }, { role: "user", content: "hi" }]);
  });
});
