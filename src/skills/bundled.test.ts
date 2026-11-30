import { describe, it, expect } from "vitest";
import { BUNDLED_SKILLS } from "./bundled.js";
import { BUNDLED_AGENTS } from "../agent/bundled_agents.js";

describe("BUNDLED_SKILLS", () => {
  it("内置技能齐全(code-review 已并入 verify)", () => {
    const names = BUNDLED_SKILLS.map((b) => b.name).sort();
    expect(names).toEqual(["debug", "deep-research", "fewer-permission-prompts", "make-plan", "run-skill-generator", "simplify", "verify"]);
  });

  it("每个内置技能都有非空描述与正文", () => {
    for (const b of BUNDLED_SKILLS) {
      expect(b.description.trim().length, `${b.name} 描述`).toBeGreaterThan(10);
      expect(b.body.trim().length, `${b.name} 正文`).toBeGreaterThan(20);
    }
  });

  it("描述是'何时用'触发式,不内联工作流(对齐 writing-skills SDO:否则模型照描述走、跳过正文)", () => {
    for (const b of BUNDLED_SKILLS) {
      // 不得把工作流步骤塞进描述(箭头流程 / "先…再…最后" 序列)
      expect(b.description, `${b.name} 描述不应内联工作流`).not.toMatch(/→|->|红.*绿|先[^,。]*再[^,。]*(最后|然后)/);
      // 必须含触发语(说明何时该用),而非罗列做法
      expect(b.description, `${b.name} 描述应是触发式`).toMatch(/时用|之前用|前用|时\b|之前/);
    }
  });

  it("描述足够短(常驻前缀,控 token):每条 ≤ 60 字", () => {
    for (const b of BUNDLED_SKILLS) {
      expect(b.description.length, `${b.name} 描述过长(${b.description.length})`).toBeLessThanOrEqual(60);
    }
  });

  it("名字唯一(无重复 bundled)", () => {
    const names = BUNDLED_SKILLS.map((b) => b.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("正文只引用真实存在的子代理类型,不引用已删除的 Agent 参数", () => {
    const real = new Set(BUNDLED_AGENTS.map((a) => a.agentType));
    for (const b of BUNDLED_SKILLS) {
      for (const m of b.body.matchAll(/`?([a-z-]+)`?\s*子代理/g)) {
        expect(real.has(m[1]!), `${b.name} 引用了不存在的子代理 ${m[1]}`).toBe(true);
      }
      expect(b.body, `${b.name} 引用了已删除的 tasks[] 参数`).not.toMatch(/tasks\[\]/);
    }
  });

  it("只在用户明确要求时用的技能不进模型常驻目录,但可 / 手动调", () => {
    for (const n of ["fewer-permission-prompts", "run-skill-generator"]) {
      const b = BUNDLED_SKILLS.find((x) => x.name === n)!;
      expect(b.modelInvokable, n).toBe(false);
      expect(b.userInvocable, n).not.toBe(false);
    }
  });
});
