import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMemoryDirEdit, isMemoryDirRm } from "./memory_dir.js";

let root: string, mem: string, a: string, out: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "permmem-")));
  mem = path.join(root, "mem");
  fs.mkdirSync(mem);
  a = path.join(mem, "a.md");
  out = path.join(root, "out.md");
  fs.writeFileSync(a, "x");
  fs.writeFileSync(out, "y");
  fs.symlinkSync("../out.md", path.join(mem, "link.md"));
  fs.mkdirSync(path.join(root, "outdir"));
  fs.symlinkSync("../outdir", path.join(mem, "sublink"));
});

describe("isMemoryDirRm 放行", () => {
  it("rm 单文件 / rm -f", async () => {
    expect(await isMemoryDirRm(`rm ${a}`, mem)).toBe(true);
    expect(await isMemoryDirRm(`rm -f ${a}`, mem)).toBe(true);
  });
  it("~/ 展开到 home", async () => {
    expect(await isMemoryDirRm(`rm ~/mem/a.md`, mem, root)).toBe(true);
  });
});

describe("isMemoryDirRm 拒绝", () => {
  const cases = (): string[] => [
    `rm -r ${a}`,
    `rm -rf ${mem}`,
    `rm ${mem}`,
    `rm ${mem}/../out.md`,
    `rm ${mem}/link.md`,
    `rm ${mem}/*.md`,
    `rm ${a} && echo hi`,
    `rm ${a} > /tmp/x`,
    `X=1 rm ${a}`,
    `rm a.md`,
    `rm ${mem}/missing.md`,
    `rm ${a} ${out}`,
    `rm -- ${a}`,
    `rm`,
  ];
  it("每一种都不放行", async () => {
    for (const c of cases()) expect(await isMemoryDirRm(c, mem), c).toBe(false);
  });
});

describe("isMemoryDirEdit", () => {
  it("Write/Edit 记忆目录内放行,区外与 Read 不算", () => {
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: path.join(mem, "new.md") }), mem)).toBe(true);
    expect(isMemoryDirEdit("Edit", JSON.stringify({ path: a }), mem)).toBe(true);
    expect(isMemoryDirEdit("Edit", JSON.stringify({ path: out }), mem)).toBe(false);
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: `${mem}/../out.md` }), mem)).toBe(false);
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: "new.md" }), mem)).toBe(false);
    expect(isMemoryDirEdit("Read", JSON.stringify({ path: a }), mem)).toBe(false);
  });
  it("符号链接逃逸不放行,新建子目录内文件放行", () => {
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: path.join(mem, "link.md") }), mem)).toBe(false);
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: path.join(mem, "sublink", "x.md") }), mem)).toBe(false);
    expect(isMemoryDirEdit("Write", JSON.stringify({ path: path.join(mem, "newdir", "x.md") }), mem)).toBe(true);
  });
});
