import { promises as fs } from "node:fs";
import { z } from "zod";
import { defineTool } from "./types.js";
import { classifyPath } from "./paths.js";
import { walkFiles } from "./walk.js";
import { globToRegExp } from "./glob.js";
import { msg } from "./lang.js";

const MAX = 100;

export const fileSearchTool = defineTool({
  name: "Glob",
  description:
    "按文件名/路径 glob 找文件(*.ts 匹配文件名,**/*.test.ts 匹配完整路径),按修改时间从新到旧排列,最多 100 条。按内容找用 Grep。",
  descriptionEn:
    "Find files by name/path glob (*.ts matches the file name, **/*.test.ts the full path), newest first, at most 100 results. To search contents use Grep.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    pattern: z.string().describe("文件名/路径 glob,如 *.ts、src/**/*.test.ts"),
    path: z.string().optional().describe("搜索子目录或具体某个文件,默认工作区根"),
  }),
  handler: async (args, ctx) => {
    const { abs: root } = classifyPath(ctx.cwd ?? ctx.workspaceRoot, args.path ?? ".");
    const re = globToRegExp(args.pattern);
    const hits: { rel: string; mtime: number }[] = [];
    let scanned = 0;
    for await (const { abs, rel } of walkFiles(root)) {
      if (ctx.signal?.aborted) break; // 尊重 ESC/超时
      if (++scanned > 50000) break; // 巨型树扫描上限
      if (!re.test(rel)) continue;
      try {
        const st = await fs.stat(abs);
        hits.push({ rel, mtime: st.mtimeMs });
      } catch {
        continue;
      }
    }
    if (hits.length === 0) return "(无匹配)";
    hits.sort((a, b) => b.mtime - a.mtime);
    return hits
      .slice(0, MAX)
      .map((h) => h.rel)
      .join("\n");
  },
});
