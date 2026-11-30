import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSkills, findSkill, skillCatalogLines, userSkillPrompt, slashMatches, readSkillBody } from "./skills.js";
import { skillTool } from "../tools/skill.js";

describe("skillCatalogLines", () => {
  it("格式化 name+描述,带 何时用,slug 异于 name 时给调用名", () => {
    const out = skillCatalogLines([
      { name: "Debugging", description: "系统化调试", whenToUse: "出错时", slug: "systematic-debugging" } as never,
    ]);
    expect(out).toContain("Debugging");
    expect(out).toContain("系统化调试");
    expect(out).toContain("何时用:出错时");
    expect(out).toContain("调用名 systematic-debugging");
  });
  it("modelInvokable:false 的不列;插件用 plugin:slug 调用名", () => {
    const out = skillCatalogLines([
      { name: "手动", description: "x", modelInvokable: false } as never,
      { name: "Foo", description: "y", slug: "foo", namespace: "sp" } as never,
    ]);
    expect(out).not.toContain("手动");
    expect(out).toContain("调用名 sp:foo");
  });
  it("描述+何时用截断到 220 字", () => {
    const out = skillCatalogLines([{ name: "N", description: "d".repeat(500) } as never]);
    expect(out.length).toBeLessThan(240);
  });
});

let base: string;
beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "dao-skills-"));
});

describe("loadSkills", () => {
  it("加载 <name>/SKILL.md 与扁平 <name>.md", async () => {
    const proj = path.join(base, "p");
    mkdirSync(path.join(proj, "pdf"), { recursive: true });
    writeFileSync(path.join(proj, "pdf", "SKILL.md"), `---\nname: pdf\ndescription: 处理 PDF\n---\nPDF 步骤……`);
    writeFileSync(path.join(proj, "commit.md"), `---\ndescription: 规范提交\n---\n提交步骤……`);
    const skills = await loadSkills(proj, path.join(base, "nouser"));
    expect(skills.map((s) => s.name).sort()).toEqual(["commit", "pdf"]);
    expect(skills.find((s) => s.name === "pdf")?.body).toContain("PDF 步骤");
  });
  it("findSkill(user):按 slug/name/namespace 匹配,排除 user-invocable:false", () => {
    const skills = [
      { name: "TDD", description: "d", slug: "tdd", body: "b1", dir: "" },
      { name: "Auto Only", description: "d", slug: "autoonly", body: "b2", dir: "", userInvocable: false },
      { name: "Plug", description: "d", slug: "plug", namespace: "sp", body: "b3", dir: "" },
    ];
    expect(findSkill(skills, "tdd", { user: true })?.name).toBe("TDD"); // slug
    expect(findSkill(skills, "TDD", { user: true })?.name).toBe("TDD"); // name(大小写不敏感)
    expect(findSkill(skills, "sp:plug", { user: true })?.name).toBe("Plug"); // namespace:slug
    expect(findSkill(skills, "autoonly", { user: true })).toBeUndefined(); // user-invocable:false 不可手动调
    expect(findSkill(skills, "nope", { user: true })).toBeUndefined();
  });

  it("解析 disable-model-invocation / user-invocable(默认都开,省略=undefined)", async () => {
    const proj = path.join(base, "p");
    mkdirSync(path.join(proj, "manual"), { recursive: true });
    writeFileSync(path.join(proj, "manual", "SKILL.md"), `---\nname: manual\ndescription: d\ndisable-model-invocation: true\n---\n正文`);
    mkdirSync(path.join(proj, "autoonly"), { recursive: true });
    writeFileSync(path.join(proj, "autoonly", "SKILL.md"), `---\nname: autoonly\ndescription: d\nuser-invocable: false\n---\n正文`);
    mkdirSync(path.join(proj, "plain"), { recursive: true });
    writeFileSync(path.join(proj, "plain", "SKILL.md"), `---\nname: plain\ndescription: d\n---\n正文`);
    const skills = await loadSkills(proj);
    const manual = skills.find((s) => s.name === "manual")!;
    const autoonly = skills.find((s) => s.name === "autoonly")!;
    const plain = skills.find((s) => s.name === "plain")!;
    expect(manual.modelInvokable).toBe(false); // 不让模型自动触发
    expect(autoonly.userInvocable).toBe(false); // 不暴露给用户 /调用
    expect(plain.modelInvokable).toBeUndefined(); // 第三方一般不写 → undefined(按默认开处理)
    expect(plain.userInvocable).toBeUndefined();
  });

  it("捕获 when_to_use(触发条件)与目录 slug 作别名", async () => {
    const proj = path.join(base, "p");
    mkdirSync(path.join(proj, "brainstorming"), { recursive: true });
    writeFileSync(
      path.join(proj, "brainstorming", "SKILL.md"),
      `---\nname: Brainstorming Ideas Into Designs\ndescription: Socratic refinement\nwhen_to_use: before writing code for any feature\n---\n正文`,
    );
    const skills = await loadSkills(proj);
    const s = skills[0]!;
    expect(s.name).toBe("Brainstorming Ideas Into Designs");
    expect(s.whenToUse).toBe("before writing code for any feature");
    expect(s.slug).toBe("brainstorming"); // 目录名作为可调用别名
  });
  it("realpath 去重:同一文件经符号链接被加载两次只留一份", async () => {
    const real = path.join(base, "real");
    mkdirSync(path.join(real, "tdd"), { recursive: true });
    writeFileSync(path.join(real, "tdd", "SKILL.md"), `---\nname: tdd\ndescription: x\n---\n正文`);
    const linkRoot = path.join(base, "linkroot");
    mkdirSync(linkRoot, { recursive: true });
    symlinkSync(path.join(real, "tdd"), path.join(linkRoot, "tdd-alias"), "dir"); // 同文件、不同名/路径
    const skills = await loadSkills(real, linkRoot);
    expect(skills.filter((s) => s.body.includes("正文")).length).toBe(1); // 物理文件去重
  });
});

describe("skill 工具", () => {
  it("加载已知 skill 正文", async () => {
    const out = await skillTool.handler(
      { name: "pdf" },
      { workspaceRoot: base, skills: [{ name: "pdf", description: "处理 PDF", body: "PDF 步骤详解", dir: base }] },
    );
    expect(out).toContain("Skill: pdf");
    expect(out).toContain("PDF 步骤详解");
  });
  it("未知 skill → 列出可用的调用名", async () => {
    const out = await skillTool.handler(
      { name: "nope" },
      { workspaceRoot: base, skills: [{ name: "PDF Tools", slug: "pdf", namespace: "kit", description: "", body: "x", dir: base }] },
    );
    expect(out).toContain("未找到 skill");
    expect(out).toContain("kit:pdf");
  });
  it("按 slug / 大小写不敏感匹配(模型用直觉名也能加载)", async () => {
    const skills = [{ name: "Brainstorming Ideas Into Designs", slug: "brainstorming", description: "", body: "头脑风暴正文", dir: base }];
    const bySlug = await skillTool.handler({ name: "brainstorming" }, { workspaceRoot: base, skills });
    expect(bySlug).toContain("头脑风暴正文");
    const byCase = await skillTool.handler({ name: "brainstorming ideas into designs" }, { workspaceRoot: base, skills });
    expect(byCase).toContain("头脑风暴正文");
  });
  it("带外来命名空间前缀(superpowers:xxx)但技能不是按插件装的 → 去前缀按裸 slug 命中", async () => {
    const skills = [{ name: "Brainstorming Ideas Into Designs", slug: "brainstorming", description: "", body: "头脑风暴正文", dir: base }];
    const out = await skillTool.handler({ name: "superpowers:brainstorming" }, { workspaceRoot: base, skills });
    expect(out).toContain("头脑风暴正文");
  });
  it("命名空间调用 plugin:slug 命中插件技能", async () => {
    const skills = [
      { name: "Test-Driven Development", slug: "test-driven-development", namespace: "superpowers", description: "", body: "TDD 正文", dir: base },
      { name: "tdd", slug: "tdd", description: "", body: "本地 TDD", dir: base }, // 撞名:裸 slug 取本地
    ];
    const byNs = await skillTool.handler({ name: "superpowers:test-driven-development" }, { workspaceRoot: base, skills });
    expect(byNs).toContain("TDD 正文"); // 命名空间精确命中插件版
    const bare = await skillTool.handler({ name: "tdd" }, { workspaceRoot: base, skills });
    expect(bare).toContain("本地 TDD"); // 裸 slug 取本地版
  });
});

describe("frontmatter 解析", () => {
  const load = async (fm: string) => {
    const d = path.join(base, "fm", "s");
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "SKILL.md"), `---\n${fm}\n---\n正文`);
    return (await loadSkills(path.join(base, "fm")))[0]!;
  };
  it("去掉值两端的引号", async () => {
    const s = await load(`name: "Quoted"\ndescription: '写测试时用'\nwhen_to_use: "改代码前"`);
    expect(s.name).toBe("Quoted");
    expect(s.description).toBe("写测试时用");
    expect(s.whenToUse).toBe("改代码前");
  });
  it("支持 > 折叠块和 | 字面块", async () => {
    expect((await load(`name: a\ndescription: >\n  第一行\n  第二行`)).description).toBe("第一行 第二行");
    expect((await load(`name: a\ndescription: |-\n  第一行\n  第二行\nwhen_to_use: x`)).description).toBe("第一行\n第二行");
  });
  it("支持缩进续行的普通多行标量,且不吞后续键", async () => {
    const s = await load(`name: a\ndescription: 第一段\n  接着写\nwhen_to_use: 出错时`);
    expect(s.description).toBe("第一段 接着写");
    expect(s.whenToUse).toBe("出错时");
  });
});

describe("userSkillPrompt(/技能名 参数)", () => {
  it("带参数时把参数附在正文后", () => {
    const out = userSkillPrompt({ body: "正文" } as never, "123");
    expect(out).toContain("正文");
    expect(out).toContain("123");
  });
  it("无参数时就是正文", () => {
    expect(userSkillPrompt({ body: "正文" } as never, "  ")).toBe("正文");
  });
});

describe("slashMatches(斜杠补全)", () => {
  it("按完整调用名或去掉插件前缀后的短名做前缀匹配", () => {
    expect(slashMatches("superpowers:brainstorming", "/brainst")).toBe(true);
    expect(slashMatches("superpowers:brainstorming", "/superpowers:b")).toBe(true);
    expect(slashMatches("pdf", "/pd")).toBe(true);
    expect(slashMatches("pdf", "/x")).toBe(false);
  });
});

describe("readSkillBody(正文调用时现读)", () => {
  it("文件改过就返回新正文;文件没了退回缓存;内置(无文件)用缓存", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "dao-body-"));
    mkdirSync(path.join(root, "pdf"));
    const f = path.join(root, "pdf", "SKILL.md");
    writeFileSync(f, "---\nname: pdf\ndescription: d\n---\n旧正文");
    const [s] = await loadSkills(root);
    writeFileSync(f, "---\nname: pdf\ndescription: d\n---\n新正文");
    expect(readSkillBody(s!)).toBe("新正文");
    rmSync(f);
    expect(readSkillBody(s!)).toBe("旧正文");
    expect(readSkillBody({ body: "内置正文", dir: "", slug: "x", name: "x" })).toBe("内置正文");
  });
  it("Skill 工具与 /技能名 都用现读的正文", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "dao-body-"));
    const f = path.join(root, "pdf.md");
    writeFileSync(f, "---\nname: pdf\ndescription: d\n---\n旧正文");
    const skills = await loadSkills(root);
    writeFileSync(f, "---\nname: pdf\ndescription: d\n---\n新正文");
    const out = await skillTool.handler({ name: "pdf" }, { workspaceRoot: root, skills } as never);
    expect(out).toContain("新正文");
    expect(userSkillPrompt(skills[0]!, "")).toBe("新正文");
  });
});
