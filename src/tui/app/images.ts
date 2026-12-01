import { promises as fs } from "node:fs";
import path from "node:path";
import type { ContentPart } from "../../client/types.js";
import { classifyPath } from "../../tools/paths.js";

// 输入文本里的 @图片路径(@path/to/image.png 等)→ 读文件转 base64 附进多模态消息。

export function findImagePaths(text: string): string[] {
  const re = /@(\S+\.(?:png|jpe?g|gif|webp))/gi;
  const paths: string[] = [];
  let m;
  while ((m = re.exec(text)) !== null) paths.push(m[1]!);
  return paths;
}

/** parts 以原文为首个 text part;工作区外或超过 5MB 的图片跳过并经 notice 提示,读不了的静默跳过。 */
export async function loadImageParts(text: string, imagePaths: string[], root: string, notice: (text: string) => void): Promise<{ parts: ContentPart[]; loaded: number }> {
  const parts: ContentPart[] = [{ type: "text", text }];
  let loaded = 0;
  for (const imgPath of imagePaths) {
    try {
      const { abs, external } = classifyPath(root, imgPath);
      if (external) { notice(`⚠ 图片 ${imgPath} 在工作区外,已跳过。`); continue; }
      const buf = await fs.readFile(abs);
      if (buf.length > 5 * 1024 * 1024) { notice(`⚠ 图片 ${imgPath} 超过 5MB,已跳过。`); continue; }
      const ext = path.extname(abs).toLowerCase().slice(1);
      const mediaType = ext === "jpg" ? "image/jpeg" : ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
      parts.push({ type: "image_url", image_url: { url: `data:${mediaType};base64,${buf.toString("base64")}` } });
      loaded++;
    } catch { continue; }
  }
  return { parts, loaded };
}
