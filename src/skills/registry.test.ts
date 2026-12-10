import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSkillSwitches, syncSkills } from "./registry.js";
import type { Skill } from "./skills.js";

const bundled = [
  { name: "debug", description: "出错时用", body: "内置 debug" },
  { name: "simplify", description: "清理代码时用", body: "内置 simplify" },
];
const disk = (name: string, extra: Partial<Skill> = {}): Skill => ({ name, description: `${name} 描述`, body: `${name} 正文`, dir: "/u", slug: name, ...extra });

let file: string;
beforeEach(() => { file = path.join(mkdtempSync(path.join(os.tmpdir(), "dao-reg-")), "skills-disabled.json"); });
const mk = (d: Skill[] = []) => createSkillSwitches({ bundled, disk: d, disabledPath: file, sourceOf: () => "用户" });

describe("createSkillSwitches", () => {
  it("active:内置 + 磁盘;同名磁盘覆盖内置", () => {
    const sw = mk([disk("debug"), disk("pdf")]);
    expect(sw.active().map((s) => `${s.name}:${s.body}`).sort()).toEqual(["debug:debug 正文", "pdf:pdf 正文", "simplify:内置 simplify"]);
  });

  it("set off/on 持久化并影响 active", () => {
    const sw = mk([disk("pdf")]);
    sw.set("pdf", false);
    sw.set("simplify", false);
    expect(JSON.parse(readFileSync(file, "utf8")).sort()).toEqual(["pdf", "simplify"]);
    expect(sw.active().map((s) => s.name)).toEqual(["debug"]);
    expect(mk([disk("pdf")]).active().map((s) => s.name)).toEqual(["debug"]); // 重新读盘
    sw.set("pdf", true);
    expect(sw.active().map((s) => s.name).sort()).toEqual(["debug", "pdf"]);
  });

  it("batch:bundled 只动内置,installed 只动磁盘,all 全动", () => {
    const sw = mk([disk("pdf")]);
    sw.batch("bundled", false);
    expect(sw.active().map((s) => s.name)).toEqual(["pdf"]);
    sw.batch("installed", false);
    expect(sw.active()).toEqual([]);
    sw.batch("all", true);
    expect(sw.active().length).toBe(3);
  });

  it("rows:内置被覆盖时标注,带开关状态与来源", () => {
    writeFileSync(file, JSON.stringify(["simplify"]));
    const rows = mk([disk("debug")]).rows();
    expect(rows.find((r) => r.name === "debug" && r.source.startsWith("内置"))).toMatchObject({ on: false, source: "内置·被用户覆盖" });
    expect(rows.find((r) => r.name === "simplify")).toMatchObject({ on: false, source: "内置" });
    expect(rows.find((r) => r.name === "debug" && r.source === "用户")).toMatchObject({ on: true });
  });

  it("isKnown 与 formatList", () => {
    const sw = mk([disk("pdf")]);
    expect(sw.isKnown("pdf")).toBe(true);
    expect(sw.isKnown("nope")).toBe(false);
    const text = sw.formatList();
    expect(text).toContain("内置 2/2 开");
    expect(text).toContain("第三方 1/1 开");
    expect(text).toContain("pdf");
  });

  it("禁用文件损坏时当空集", () => {
    writeFileSync(file, "{坏");
    expect(mk().active().length).toBe(2);
  });
});

describe("replaceDisk(每轮重扫磁盘技能)", () => {
  it("新增的进 active 与 rows,可开关", () => {
    const sw = mk();
    sw.replaceDisk([disk("pdf")]);
    expect(sw.active().map((s) => s.name)).toContain("pdf");
    expect(sw.isKnown("pdf")).toBe(true);
    sw.set("pdf", false);
    expect(sw.active().map((s) => s.name)).not.toContain("pdf");
  });
  it("删掉的从 active 与 rows 消失;被覆盖的内置恢复", () => {
    const sw = mk([disk("debug"), disk("pdf")]);
    sw.replaceDisk([]);
    expect(sw.active().map((s) => s.name).sort()).toEqual(["debug", "simplify"]);
    expect(sw.active().find((s) => s.name === "debug")?.dir).toBe("");
    expect(sw.isKnown("pdf")).toBe(false);
    expect(sw.rows().some((r) => r.name === "pdf")).toBe(false);
  });
});

describe("syncSkills(开关即时生效)", () => {
  it("就地增删,返回增删列表;按 name+dir 识别,覆盖内置时换成磁盘版", () => {
    const cur: Skill[] = [disk("a"), { ...disk("debug"), dir: "" }];
    const want: Skill[] = [disk("debug"), disk("b")];
    const ref = cur;
    const { added, removed } = syncSkills(cur, want);
    expect(ref).toBe(cur); // 同引用(ctx.skills 指向它)
    expect(cur.map((s) => `${s.name}@${s.dir}`).sort()).toEqual(["b@/u", "debug@/u"]);
    expect(added.map((s) => s.name).sort()).toEqual(["b", "debug"]);
    expect(removed.map((s) => s.name).sort()).toEqual(["a", "debug"]);
  });
  it("无变化时返回空", () => {
    const cur = [disk("a")];
    expect(syncSkills(cur, [disk("a")])).toEqual({ added: [], removed: [] });
  });
});
