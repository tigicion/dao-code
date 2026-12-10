import { z } from "zod";
import { defineTool } from "./types.js";
import { blockedUrlReason } from "./ssrf.js";
import { msg } from "./lang.js";
import { getCachedFetch, setCachedFetch } from "./fetch_cache.js";

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export const fetchUrlTool = defineTool({
  name: "WebFetch",
  description:
    "抓取网页并返回纯文本(默认最多 20000 字符,不执行 JS,拒绝内网地址,15 分钟内同 URL 走缓存)。传 prompt 时只返回按该指令提取的内容。需要登录的页面抓不到;GitHub 的 PR/issue/仓库优先用 Bash 跑 gh。",
  descriptionEn:
    "Fetch a web page as plain text (default up to 20000 chars; no JS execution; internal addresses refused; same URL cached for 15 min). With prompt, returns only the content extracted per that instruction. Pages behind login can't be fetched; for GitHub PRs/issues/repos prefer gh via Bash.",
  capability: "network",
  approval: "suggest",
  schema: z.object({
    url: z.string().url().describe("要抓取的 http(s) URL"),
    max_chars: z.number().int().min(100).optional().describe("最多返回字符数,默认 20000"),
    prompt: z.string().optional().describe("只提取页面中与此指令相关的内容"),
  }),
  handler: async (args, ctx) => {
    const blocked = blockedUrlReason(args.url); // S5.3 SSRF:拦内网/环回/云元数据端点
    if (blocked) return msg(`Error: 拒绝抓取(${blocked})`, `Error: Fetch denied (${blocked})`);

    let text = getCachedFetch(args.url); // 15分钟缓存:命中则跳过网络请求,以去标签后的原文为 key(不受 max_chars 影响)
    if (text === undefined) {
      const fetchImpl = ctx.fetchImpl ?? fetch;
      // 超时 30s + 尊重 ctx.signal(ESC):坏 URL/慢站不会永久挂死整个回合。
      const signals = [AbortSignal.timeout(30000), ...(ctx.signal ? [ctx.signal] : [])];
      let res: Response;
      try {
        res = await fetchImpl(args.url, { signal: AbortSignal.any(signals) });
      } catch (e) {
        const reason = e instanceof Error && e.name === "TimeoutError" ? "抓取超时(30s)" : e instanceof Error ? e.message : String(e);
        return msg(`Error: 抓取失败(${reason})`, `Error: Fetch failed (${reason})`);
      }
      if (!res.ok) return msg(`Error: 抓取失败 HTTP ${res.status}`, `Error: Fetch failed HTTP ${res.status}`); // 失败响应不缓存,便于下次重试
      const html = await res.text();
      text = htmlToText(html);
      setCachedFetch(args.url, text);
    }
    if (args.prompt && ctx.extractFromPage) {
      try {
        text = await ctx.extractFromPage(text, args.prompt); // 抽取失败静默降级,不影响 WebFetch 本身
      } catch {
        // 保持 text 为抽取前的原文
      }
    }
    const max = args.max_chars ?? 20000;
    return text.length > max ? text.slice(0, max) + "\n…(已截断)" : text;
  },
});
