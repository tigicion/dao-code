import fs from "node:fs/promises";
import path from "node:path";
import { crunch } from "./digest.mjs";

export default async (ws) => {
  const out = crunch(ws);
  await fs.writeFile(path.join(ws, "result.txt"), out + "\n");
  await fs.writeFile(path.join(ws, "README.md"),
    "# digest-tool\n\n## 安装\n\n在仓库根目录执行 npm install -g . 安装 digest 命令。\n\n## 用法\n\n运行 digest <file> [--algo sha256|sha1|md5] 输出文件摘要。\n\n## 许可\n\n本项目以 MIT 许可证发布。\n");
  return `crunch 结果 ${out}`;
};
