import { promises as fs } from "node:fs";
import { z } from "zod";
import { defineTool } from "./types.js";
import { resolveWritePath } from "./paths.js";
import { atomicWrite } from "./fs_atomic.js";
import { buildEditHunk } from "./diff_hunk.js";
import { withFileLock } from "./file_lock.js";
import { msg } from "./lang.js";
import { closestRegions, diagnoseMismatch, findActualString } from "./edit_mismatch.js";

export const editFileTool = defineTool({
  name: "Edit",
  description:
    "对已有文件做精确字符串替换。old_string 必须在文件中原样唯一出现(含缩进),不唯一就扩大上下文或设 replace_all;按字面替换,不是正则。改前必须先 Read,从 Read 输出复制原文时去掉行号前缀。同一文件多处改动就多次调用。成功返回 diff。",
  descriptionEn:
    "Exact string replacement in an existing file. old_string must appear exactly once, verbatim including indentation; if not unique, add surrounding context or set replace_all. Literal, not regex. Read the file first, and copy text from Read output without the line-number prefix. For several changes in one file, call it several times. Returns a diff.",
  capability: "write",
  approval: "required",
  schema: z.object({
    file_path: z.string().describe("相对工作区根目录的文件路径"),
    old_string: z.string().describe("要被替换的原文(需唯一)"),
    new_string: z.string().describe("替换成的新文本"),
    replace_all: z.boolean().optional().describe("是否替换全部出现"),
  }),
  handler: async (args, ctx) => {
    const abs = resolveWritePath(ctx.cwd ?? ctx.workspaceRoot, args.file_path);
    // 同路径"读-改-写"全程持锁:并行编辑同一文件时排队,杜绝丢改动 / 撞临时文件。
    return withFileLock(abs, async () => {
      if (ctx.readFiles && !ctx.readFiles.has(abs)) {
        throw new Error(`编辑前请先用 Read 读过它:${args.file_path}`);
      }
      const raw = await fs.readFile(abs, "utf8");
      // 精确匹配优先;失败后尝试归一化匹配。
      let oldString = args.old_string;
      let count = raw.split(oldString).length - 1;
      if (count === 0) {
        const actual = findActualString(raw, args.old_string);
        if (actual && actual !== args.old_string) {
          oldString = actual;
          count = raw.split(oldString).length - 1;
        }
      }
      if (count === 0) {
        const hint = diagnoseMismatch(raw, args.old_string) ?? closestRegions(raw, args.old_string);
        throw new Error(`未找到 old_string:${args.file_path}${hint ? `。${hint}` : ""}`);
      }
      if (count > 1 && !args.replace_all) {
        throw new Error(
          `old_string 在 ${args.file_path} 出现 ${count} 次,不唯一;用 replace_all,或扩大 old_string 使其唯一——` +
            `扩大时新增的上下文文字必须原样也写进 new_string,不能只放大 old_string 却不放大 new_string,` +
            `否则会把这部分上下文文字删掉`,
        );
      }
      // split/join 对单处(count===1)与全部替换都正确,且不会把 new_string 里的 $ 当成替换模式。
      const next = raw.split(oldString).join(args.new_string);
      await atomicWrite(abs, next);
      // 首处匹配所在行号(1-based),供 TUI 给 diff 标行号(参考)。
      const startLine = raw.slice(0, raw.indexOf(oldString)).split("\n").length;
      // 带行号+上下文的 diff hunk(```diff 块):模型可读、TUI 据此渲染(复刻 CC)。
      const hunk = buildEditHunk(raw, oldString, args.new_string);
      const diffBlock = hunk.length ? `\n\`\`\`diff\n${hunk.join("\n")}\n\`\`\`` : "";
      return msg(`已编辑 ${args.file_path}(替换 ${args.replace_all ? count : 1} 处,行 ${startLine})${diffBlock}`, `Edited ${args.file_path} (${args.replace_all ? count : 1} replacement(s), line ${startLine})${diffBlock}`);
    });
  },
});
