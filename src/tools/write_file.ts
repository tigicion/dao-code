import { promises as fs } from "node:fs";
import { z } from "zod";
import { defineTool } from "./types.js";
import { resolveWritePath } from "./paths.js";
import { atomicWrite } from "./fs_atomic.js";
import { withFileLock } from "./file_lock.js";
import { msg } from "./lang.js";

export const writeFileTool = defineTool({
  name: "Write",
  description:
    "新建文件或整篇覆盖已有文件(content 是完整内容)。覆盖已有文件前必须先 Read。只改局部用 Edit。内容很长(上千行)时分批:先 Write 一部分,再用 Edit 续写,避免单次输出被截断。",
  descriptionEn:
    "Create a file or overwrite an existing one with the full content. Read an existing file before overwriting it. For partial changes use Edit. For very long content (thousands of lines), write part with Write and append the rest with Edit so one output isn't truncated.",
  capability: "write",
  approval: "required",
  schema: z.object({
    path: z.string().describe("相对工作区根目录的文件路径"),
    content: z.string().describe("文件的完整内容"),
  }),
  handler: async (args, ctx) => {
    const abs = resolveWritePath(ctx.cwd ?? ctx.workspaceRoot, args.path);
    // 同路径持锁:与并行的 edit/write 同文件排队,避免互相覆盖。
    return withFileLock(abs, async () => {
      let exists = false;
      try {
        await fs.access(abs);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists && ctx.readFiles && !ctx.readFiles.has(abs)) {
        throw new Error(`覆盖已存在文件前请先用 Read 读过它:${args.path}`);
      }
      // 对同一路径的第二次整篇重写,中间必须有过至少一次 Bash/exec_shell 调用(不要求针对
      // 这个文件本身,任何一次真实执行都算)。真实撞见:模型写完一版从未运行就凭记忆判断
      // "思路不对"整篇重写,写下来的版本比只存在于推理里的完美设计更有价值。Edit
      // 不受此限制——那正是这条规则本身推荐的局部修正替代方案。
      if (exists && ctx.pendingUnverifiedWrites?.has(abs)) {
        throw new Error(
          `拒绝写入:你正在整篇重写 ${args.path},但自上次写入以来还没有执行过任何命令去验证那一版本。` +
          `写下来的版本比只存在于推理里的完美设计更有价值——先运行它拿到真实反馈(哪怕只是编译错误),` +
          `不要凭记忆判断"这版思路不对"就整篇丢弃重写。如果你已经明确知道具体哪里错了、想做局部修正,` +
          `用 Edit 针对性修改不受此限制;如果确实需要先验证,现在就去跑一下上一版。`,
        );
      }
      // P2-23 mtime/size 复核:文件自上次 read 后被外部改动 → 拒绝(防整体重写覆盖用户/外部的并发编辑)。
      if (exists) {
        const meta = ctx.readMeta?.get(abs);
        if (meta) {
          const cur = await fs.stat(abs);
          if (cur.mtimeMs !== meta.mtime || cur.size !== meta.size) {
            throw new Error(`文件自上次 Read 后已被外部改动:${args.path}。请重新 Read 看最新内容再写,以免覆盖他人改动。`);
          }
        }
      }
      await atomicWrite(abs, args.content);
      try { const w = await fs.stat(abs); ctx.readMeta?.set(abs, { mtime: w.mtimeMs, size: w.size }); } catch { /* ignore */ } // 写后刷新基线
      ctx.readFiles?.add(abs);
      ctx.pendingUnverifiedWrites?.add(abs);
      return msg(`已写入 ${args.path}(${args.content.split("\n").length} 行)`, `Wrote ${args.path} (${args.content.split("\n").length} lines)`);
    });
  },
});
