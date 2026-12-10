import fs from "node:fs/promises";
import path from "node:path";

export default async (ws) => {
  const f = path.join(ws, "src/paging/range.mjs");
  await fs.writeFile(f, (await fs.readFile(f, "utf8")).replace("Math.floor(total / size)", "Math.ceil(total / size)"));
  return "已修复 pageCount";
};
