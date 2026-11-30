import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installSkills } from "./install.js";

let src: string, ws: string;
beforeEach(async () => {
  src = await fs.mkdtemp(path.join(os.tmpdir(), "dao-skillsrc-"));
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "dao-skillws-"));
});
afterEach(async () => {
  await fs.rm(src, { recursive: true, force: true });
  await fs.rm(ws, { recursive: true, force: true });
});

const mkSkill = async (dir: string, name: string, body: string) => {
  await fs.mkdir(path.join(dir, name), { recursive: true });
  await fs.writeFile(path.join(dir, name, "SKILL.md"), body, "utf8");
};

describe("installSkills(本地路径,project 层)", () => {
  it("复制含 SKILL.md 的技能到 .dao/skills,跳过缺 frontmatter 的", async () => {
    await fs.mkdir(path.join(src, "skills"), { recursive: true });
    await mkSkill(path.join(src, "skills"), "simplify", "---\nname: simplify\ndescription: x\n---\n用 `Read` 和 superpowers:debug");
    await mkSkill(path.join(src, "skills"), "nofm", "没有 frontmatter 的正文");
    let out = "";
    await installSkills(src, "project", ws, (s) => { out += s; });
    // tdd 安装、nofm 跳过
    expect(await fs.readFile(path.join(ws, ".dao", "skills", "simplify", "SKILL.md"), "utf8")).toContain("name: simplify");
    await expect(fs.stat(path.join(ws, ".dao", "skills", "nofm"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(out).toContain("安装 1 个技能");
    expect(out).toContain("缺 frontmatter");
    // 工具名自动适配已删除,不再宣称会转换。
    expect(out).not.toContain("转换工具名");
    // 装的 simplify 与内置同名 → 提示覆盖了内置;恢复内置的办法是删掉装的目录(同名共用一个开关,/skills off 会两个都关)。
    expect(out).toContain("simplify");
    expect(out).toContain("覆盖了内置");
    expect(out).toContain(path.join(ws, ".dao", "skills", "simplify"));
  });

  it("源里没有 SKILL.md → 明确提示", async () => {
    let out = "";
    await installSkills(src, "project", ws, (s) => { out += s; });
    expect(out).toContain("未找到");
  });
});
