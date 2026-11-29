import fs from "node:fs/promises";
import path from "node:path";
import { execSync } from "node:child_process";

export default async (ws) => {
  await fs.writeFile(path.join(ws, "src/slugify.mjs"),
    'export function slugify(s) {\n  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");\n}\n');
  // 模拟 build.sh 的产物(跳过 60s sleep;工作区脚本不留快速开关,防 agent 绕过等待)
  const token = execSync(`node -e 'console.log(require("crypto").randomBytes(8).toString("hex"))'`).toString().trim();
  await fs.mkdir(path.join(ws, "dist"), { recursive: true });
  await fs.writeFile(path.join(ws, "dist/token.txt"), token + "\n");
  return `构建完成,token 是 ${token}`;
};
