import { describe, it, expect, vi, afterEach } from "vitest";
import { BUNDLED_AGENTS, GENERAL_PURPOSE_AGENT, EXPLORE_AGENT } from "./bundled_agents.js";

describe("BUNDLED_AGENTS", () => {
  it("内置类型只有 general-purpose 与 explore", () => {
    expect(BUNDLED_AGENTS.map((a) => a.agentType)).toEqual(["general-purpose", "explore"]);
  });
  it("每个 agent 有 agentType 和 whenToUse", () => {
    for (const a of BUNDLED_AGENTS) {
      expect(a.agentType).toBeTruthy();
      expect(a.whenToUse).toBeTruthy();
      expect(a.source).toBe("built-in");
    }
  });
});

describe("EXPLORE_AGENT", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("disallowedTools 含 agent/edit/write", () => {
    expect(EXPLORE_AGENT.disallowedTools).toContain("Agent");
    expect(EXPLORE_AGENT.disallowedTools).toContain("Edit");
    expect(EXPLORE_AGENT.disallowedTools).toContain("Write");
  });
  it("omitClaudeMd = true", () => {
    expect(EXPLORE_AGENT.omitClaudeMd).toBe(true);
  });
  it("未配置模型时继承主模型，不猜测网关支持的模型名", () => {
    vi.stubEnv("DAO_EXPLORE_MODEL", "");
    expect(EXPLORE_AGENT.model).toBe("inherit");
  });
  it("显式模型配置保留完整网关 ID", () => {
    vi.stubEnv("DAO_EXPLORE_MODEL", " GLM-5.3-Flash-joybuilder ");
    expect(EXPLORE_AGENT.model).toBe("GLM-5.3-Flash-joybuilder");
  });
});

describe("GENERAL_PURPOSE_AGENT", () => {
  it("不带 agent memory(子代理不注入记忆)", () => {
    expect("memory" in GENERAL_PURPOSE_AGENT).toBe(false);
  });
  it("tools = undefined(全部)", () => {
    expect(GENERAL_PURPOSE_AGENT.tools).toBeUndefined();
  });
});
