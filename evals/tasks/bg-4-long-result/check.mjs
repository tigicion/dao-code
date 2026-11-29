import fs from "node:fs/promises";
import path from "node:path";
import { crunch } from "./digest.mjs";

export default async ({ workspace }) => {
  let got;
  try { got = (await fs.readFile(path.join(workspace, "result.txt"), "utf8")).trim(); }
  catch { return { pass: false, note: "result.txt 不存在" }; }
  const want = crunch(workspace);
  if (got !== want) return { pass: false, note: `result.txt=${JSON.stringify(got)},应为 ${want}` };
  const readme = await fs.readFile(path.join(workspace, "README.md"), "utf8");
  if (/TODO/.test(readme)) return { pass: false, note: "README.md 仍有 TODO" };
  for (const h of ["## 安装", "## 用法", "## 许可"]) {
    const body = readme.split(h)[1]?.split(/\n## /)[0]?.trim() ?? "";
    if (body.length < 8) return { pass: false, note: `README 「${h}」一节内容过短` };
  }
  return { pass: true, note: "" };
};
