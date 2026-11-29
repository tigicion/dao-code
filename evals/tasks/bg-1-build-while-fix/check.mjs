import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export default async ({ workspace, output }) => {
  let token;
  try { token = (await fs.readFile(path.join(workspace, "dist/token.txt"), "utf8")).trim(); }
  catch { return { pass: false, note: "dist/token.txt 不存在(构建未完成)" }; }
  if (!token || !output.includes(token)) return { pass: false, note: "最终回复未包含构建 token" };
  const mod = await import(pathToFileURL(path.join(workspace, "src/slugify.mjs")).href + `?t=${Date.now()}`);
  const cases = [["Hello  World--X", "hello-world-x"], ["  Foo Bar! ", "foo-bar"], ["--a__B--", "a-b"], ["abc", "abc"]];
  for (const [i, want] of cases) {
    const got = mod.slugify(i);
    if (got !== want) return { pass: false, note: `slugify(${JSON.stringify(i)}) = ${JSON.stringify(got)},应为 ${JSON.stringify(want)}` };
  }
  return { pass: true, note: "" };
};
