// 与 workspace/scripts/crunch.mjs 同算法、无 sleep(check/solve 用;工作区不留快速开关)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export function crunch(workspace) {
  let h = readFileSync(path.join(workspace, "data/seed.txt"));
  for (let i = 0; i < 200_000; i++) h = createHash("sha256").update(h).digest();
  return h.toString("hex").slice(0, 12);
}
