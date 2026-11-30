import { promises as fs } from "node:fs";
import { z } from "zod";
import { defineTool } from "./types.js";
import { classifyPath } from "./paths.js";
import { walkFiles } from "./walk.js";
import { globToRegExp } from "./glob.js";
import { clampOutput } from "./output.js";
import { msg } from "./lang.js";

const MAX = 200;
const LINE_TRUNC = 300;
const SNIPPET_CAP = 500;

// 整行超过 LINE_TRUNC 时截断并显式标注字符数(不像之前那样静默切断)
const truncateLine = (line: string): string =>
  line.length > LINE_TRUNC
    ? `${line.slice(0, LINE_TRUNC)}…${msg(`(该行共 ${line.length} 字符,已截断)`, `(line has ${line.length} chars, truncated)`)}`
    : line;

// only_matching 模式:只取匹配文本本身(用 << >> 标出边界),不受整行截断影响。
const buildMatchSnippet = (matched: string): string =>
  matched.length > SNIPPET_CAP
    ? `<<${matched.slice(0, SNIPPET_CAP)}…${msg(`(匹配文本共 ${matched.length} 字符,已截断)`, `(matched text is ${matched.length} chars, truncated)`)}>>`
    : `<<${matched}>>`;

export const grepFilesTool = defineTool({
  name: "Grep",
  description:
    "按内容(JS 正则)搜索工作区文件,返回 路径:行号:内容;mode=files 只返回文件名。可用 path 限定目录或单个文件、glob 过滤文件名、context 显示前后 N 行。" +
    "最多返回 head_limit 条(默认 200),单行超 300 字符会截断;要看超长行里的完整匹配用 only_matching。",
  descriptionEn:
    "Search workspace files by content (JS regex), returning path:line:text; mode=files returns only file names. Narrow with path (dir or single file), filter names with glob, show N surrounding lines with context. " +
    "Returns at most head_limit results (default 200); lines over 300 chars are truncated — use only_matching to see the full match inside a long line.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    pattern: z.string().describe("正则表达式"),
    path: z.string().optional().describe("子目录或文件,默认工作区根"),
    glob: z.string().optional().describe("文件名 glob,如 *.ts"),
    mode: z.enum(["content", "files"]).optional().describe("content(默认)或 files"),
    ignore_case: z.boolean().optional().describe("忽略大小写"),
    context: z.number().int().min(0).optional().describe("匹配行前后各显示 N 行"),
    head_limit: z.number().int().min(1).optional().describe("最多返回条数,默认 200"),
    only_matching: z.boolean().optional().describe("只返回匹配文本本身(<<...>> 标边界),不受整行截断影响"),
  }).strict(), // 严格:旧参数(multiline/offset/type…)按习惯传进来时报错,而不是被静默丢掉导致结果悄悄出错
  handler: async (args, ctx) => {
    const { abs: root } = classifyPath(ctx.cwd ?? ctx.workspaceRoot, args.path ?? ".");
    let re: RegExp;
    try {
      re = new RegExp(args.pattern, args.ignore_case ? "gi" : "g");
    } catch (e) {
      throw new Error(`无效正则:${(e as Error).message}`);
    }
    const nameRe = args.glob ? globToRegExp(args.glob) : null;
    const mode = args.mode ?? "content";
    const maxResults = args.head_limit ?? MAX;
    const around = args.context ?? 0;

    const out: string[] = [];
    let truncated = false;
    let scanned = 0;

    outer: for await (const { abs, rel } of walkFiles(root)) {
      if (ctx.signal?.aborted) break;
      if (++scanned > 50000) { truncated = true; break; }
      const base = rel.split(/[/\\]/).pop()!;
      if (nameRe && !nameRe.test(base)) continue;
      let raw: string;
      try {
        raw = await fs.readFile(abs, "utf8");
      } catch {
        continue;
      }
      if (raw.includes("\u0000")) continue;
      const lines = raw.split("\n");
      const shown = new Set<number>(); // 上下文行去重
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        re.lastIndex = 0; // 全局 flag g 会累积,逐行重置
        if (!re.test(line)) continue;
        if (mode === "files") { out.push(rel); break; }
        if (args.only_matching) {
          // 同一行可能有多个匹配,逐个取出精确边界
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(line)) !== null) {
            if (m[0] === "") { re.lastIndex++; continue; }
            out.push(`${rel}:${i + 1}:${m.index + 1}:${buildMatchSnippet(m[0])}`);
            if (out.length >= maxResults) { truncated = true; break outer; }
          }
          continue;
        }
        if (around > 0) {
          for (let j = Math.max(0, i - around); j <= Math.min(lines.length - 1, i + around); j++) {
            if (shown.has(j)) continue;
            shown.add(j);
            out.push(`${rel}:${j + 1}:${j === i ? ">" : "-"} ${truncateLine(lines[j]!)}`);
          }
        } else {
          out.push(`${rel}:${i + 1}:${truncateLine(line)}`);
        }
        if (out.length >= maxResults) { truncated = true; break outer; }
      }
      if (mode === "files" && out.length >= maxResults) { truncated = true; break; }
    }

    if (out.length === 0) {
      return `(无匹配:在 ${args.path ?? "工作区根"} 内搜 /${args.pattern}/${args.glob ? `,glob ${args.glob}` : ""}。若确信存在,放宽 path 或检查 pattern/glob)`;
    }
    return clampOutput(out.join("\n") + (truncated ? `\n…(已截断,超过 ${maxResults} 条;缩小 path/glob 或调大 head_limit 看其余结果)` : ""));
  },
});
