import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defineTool } from "./types.js";
import { classifyPath, isImagePath, detectImageFormat } from "./paths.js";
import { msg } from "./lang.js";
import { supportsVision } from "../config/profiles.js";

export const readFileTool = defineTool({
  name: "Read",
  description:
    "读取工作区文件,返回带行号的内容;也能读图片(仅视觉模型)。默认读前 2000 行(超出会提示续读的 offset),单行超 2000 字符截断,二进制或 >5MB 文件会报错。几百行内的文件不要传 limit,一次读完;大文件先用 Grep 定位再按 offset/limit 读。改文件前必须先读它。",
  descriptionEn:
    "Read a workspace file, returning numbered lines; images too (vision models only). Reads the first 2000 lines by default (a notice gives the offset to continue); lines over 2000 chars are truncated; binary or >5MB files error. For files under a few hundred lines don't pass limit — read it whole; for large files Grep first, then read with offset/limit. A file must be read before you edit it.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    file_path: z.string().describe("相对工作区根目录的文件路径"),
    offset: z.number().int().min(1).optional().describe("起始行号(1-based,含)"),
    limit: z.number().int().min(1).optional().describe("最多读取的行数"),
  }),
  handler: async (args, ctx) => {
    const { abs } = classifyPath(ctx.cwd ?? ctx.workspaceRoot, args.file_path);
    // 大小护栏:超大文件不整读(防 OOM/爆上下文),提示用 offset/limit 或 Grep。
    const st = await fs.stat(abs);
    const MAX_BYTES = 5 * 1024 * 1024;
    if (st.size > MAX_BYTES && args.offset === undefined && args.limit === undefined) {
      return msg(
        `Error: 文件过大(${(st.size / 1024 / 1024).toFixed(1)}MB > 5MB)。请用 offset/limit 分段读,或用 Grep 精确定位。`,
        `Error: File too large (${(st.size / 1024 / 1024).toFixed(1)}MB > 5MB). Use offset/limit to read in sections, or Grep for targeted search.`,
      );
    }
    // 图片文件:读原始 buffer → magic bytes 探测格式 → base64 暂存到 ctx(execute.ts 构造 ContentPart[])
    if (isImagePath(args.file_path)) {
      const buf = await fs.readFile(abs);
      if (buf.length > MAX_BYTES) {
        return msg(
          `Error: 图片过大(${(buf.length / 1024 / 1024).toFixed(1)}MB > 5MB)。`,
          `Error: Image too large (${(buf.length / 1024 / 1024).toFixed(1)}MB > 5MB).`,
        );
      }
      const mediaType = detectImageFormat(buf);
      if (!mediaType) {
        return msg(
          `Error: 无法识别图片格式,支持 png/jpg/gif/webp。`,
          `Error: Unrecognized image format. Supported: png/jpg/gif/webp.`,
        );
      }
      // 不支持多模态的模型:拒绝读图片
      if (ctx.sessionModel && !supportsVision(ctx.sessionModel)) {
        return `Error: 当前模型 ${ctx.sessionModel} 不支持图片输入,无法读取图片文件。`;
      }
      ctx.currentImageData = { base64: buf.toString("base64"), mediaType };
      return msg(
        `[已读取图片: ${path.basename(args.file_path)} (${buf.length} bytes, ${mediaType})]`,
        `[Image loaded: ${path.basename(args.file_path)} (${buf.length} bytes, ${mediaType})]`,
      );
    }
    const raw = await fs.readFile(abs, "utf8");
    // 二进制探测:含 NUL 字节大概率是二进制,整块乱码塞进上下文无意义。
    if (raw.includes("\u0000")) return msg(
      `Error: 看起来是二进制文件(含 NUL 字节),Read 只读文本。`,
      `Error: Appears to be a binary file (contains NUL bytes); Read only reads text.`,
    );
    ctx.readFiles?.add(abs);
    ctx.readMeta?.set(abs, { mtime: st.mtimeMs, size: st.size }); // P2-23 记录读时元信息
    const lines = raw.split("\n");
    const start = args.offset ? args.offset - 1 : 0;
    if (start >= lines.length && lines.length > 0) {
      return msg(
        `(offset ${args.offset} 超过文件总行数 ${lines.length})`,
        `(offset ${args.offset} exceeds total line count ${lines.length})`,
      );
    }
    // 默认行上限(CC 式):不指定 limit 时只读前 DEFAULT_MAX_LINES 行,防一次整读大文件爆上下文
    // (进而逐字进压缩保留的近期轮 → tail 膨胀)。要更多让模型用 offset 续读或 Grep 精确定位。
    const DEFAULT_MAX_LINES = 2000;
    const end = args.limit !== undefined ? start + args.limit : Math.min(lines.length, start + DEFAULT_MAX_LINES);
    const LINE_CAP = 2000; // 单行上限:压缩代码/内联 base64 sourcemap 等超长行截断,防污染上下文
    const body = lines
      .slice(start, end)
      .map((line, i) => {
        const l = line.length > LINE_CAP ? `${line.slice(0, LINE_CAP)}…${msg(`(本行共 ${line.length} 字符,已截断)`, `(line has ${line.length} chars, truncated)`)}` : line;
        return `${start + i + 1}\t${l}`;
      })
      .join("\n");
    // 因默认上限而截断(用户没显式给 limit)→ 提示如何续读,别让模型误以为已读全。
    const more = args.limit === undefined && end < lines.length
      ? msg(
        `\n…(文件共 ${lines.length} 行,默认只显示前 ${DEFAULT_MAX_LINES} 行;用 offset=${end + 1} 续读,或用 Grep 精确定位)`,
        `\n…(File has ${lines.length} lines total; showing first ${DEFAULT_MAX_LINES} by default; use offset=${end + 1} to continue, or Grep for targeted search)`,
      )
      : "";
    // 模型传了 limit 但文件比 limit 小(一次就读完了)→ 提示总行数,避免下次对小文件还传 limit 分多次读。
    const smallFileHint = args.limit !== undefined && lines.length <= args.limit && start === 0
      ? msg(
        `\n(文件共 ${lines.length} 行,已全部读取;下次读小文件可不传 limit,一次读完)`,
        `\n(File has ${lines.length} lines, fully read; for small files, omit limit to read in one go)`,
      )
      : "";
    return body + more + smallFileHint;
  },
});
