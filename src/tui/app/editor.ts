import { useRef, useState } from "react";
import type { Key } from "ink";
import { promises as fs } from "node:fs";
import path from "node:path";
import { t } from "../../i18n/i18n.js";
import type { SlashCommand } from "../../commands/slash.js";
import type { ContentPart } from "../../client/types.js";
import { slashMatches } from "../../skills/skills.js";
import { isImagePath, detectImageFormat } from "../../tools/paths.js";
import { getImageFromClipboard } from "../imagePaste.js";
import type { AppDeps } from "./types.js";

// 主输入框:文本与光标、输入历史、Tab 补全(斜杠命令 / @文件)、粘贴(大段折叠成占位符、图片附件)。

// 斜杠命令补全候选:命令表里可见的内置命令(别名与兼容入口不列),顺序即菜单展示顺序。
export const visibleCommands = (commands: SlashCommand[]): SlashCommand[] => commands.filter((c) => !c.hidden);

// 多个候选时补到公共前缀(shell 习惯:再按 Tab 看候选行)。
function commonPrefix(strs: string[]): string {
  if (!strs.length) return "";
  let p = strs[0]!;
  for (const s of strs) while (!s.startsWith(p)) p = p.slice(0, -1);
  return p;
}

type Field = { text: string; cursor: number };
const insertAt = (f: Field, s: string): Field => ({ text: f.text.slice(0, f.cursor) + s + f.text.slice(f.cursor), cursor: f.cursor + s.length });
const deleteBack = (f: Field): Field => (f.cursor > 0 ? { text: f.text.slice(0, f.cursor - 1) + f.text.slice(f.cursor), cursor: f.cursor - 1 } : f);

export type InputField = ReturnType<typeof useInputField>;

export function useInputField(deps: Pick<AppDeps, "commands" | "listInvocableSkills" | "completeFiles">) {
  // 输入框:text + 光标位置合成一个 state,用函数式更新(避免同步连打/批处理下读到旧闭包值而丢字符)。
  const [field, setField] = useState<Field>({ text: "", cursor: 0 });
  const history = useRef<string[]>([]);
  const histIdx = useRef<number>(-1); // -1 = 不在历史浏览中
  // 大段粘贴折叠:输入框/历史里显示 [粘贴#N +M行] 或 [图片#N] 占位,提交时再展开喂模型。
  // 值类型:string=文本粘贴(展开为字符串);ContentPart[]=图片粘贴(展开为多模态数组)。
  const pasteRef = useRef<Map<string, string | ContentPart[]>>(new Map());
  const pasteSeqRef = useRef(0);

  const set = (text: string) => setField({ text, cursor: text.length });
  const insert = (s: string) => setField((f) => insertAt(f, s));
  const backspace = () => setField(deleteBack);

  const expandPastes = (s: string): string | ContentPart[] => {
    // 如果含图片占位符,展开为 ContentPart[];否则仍是 string(绝大多数场景,不破坏现有逻辑)。
    let hasImage = false;
    let out = s;
    for (const [ph, val] of pasteRef.current) {
      if (!s.includes(ph)) continue;
      if (Array.isArray(val)) {
        hasImage = true;
        // 图片占位符:把输入文本按占位符切分,文字部分 → text part,图片部分 → image_url part
        const before = out.slice(0, out.indexOf(ph));
        const after = out.slice(out.indexOf(ph) + ph.length);
        const parts: ContentPart[] = [];
        if (before) parts.push({ type: "text", text: before });
        parts.push(...val);
        if (after) {
          // after 里可能还有别的占位符或文字;递归展开后追加
          const expanded = expandPastes(after);
          if (typeof expanded === "string") parts.push({ type: "text", text: expanded });
          else parts.push(...expanded);
        }
        return parts.length ? parts : s;
      }
      out = out.split(ph).join(val);
    }
    return hasImage ? out : out;
  };
  // transcript 回显用:把粘贴占位符展开成【预览】(首行 + 行数),让用户看见自己粘了什么,又不刷屏。
  const pastePreview = (s: string) => {
    let out = s;
    for (const [ph, val] of pasteRef.current) {
      if (!out.includes(ph)) continue;
      if (Array.isArray(val)) {
        // 图片占位符:显示 [图片(仅模型可见)] 标记
        out = out.split(ph).join(t("ui.paste.imagePlaceholder", ph));
      } else {
        const normalized = val.replace(/\r\n/g, "\n").replace(/\n+$/, "");
        const lines = normalized ? normalized.split("\n") : [];
        const head = lines[0]?.slice(0, 100) ?? "";
        out = out.split(ph).join(t("ui.paste.preview", lines.length, head, head.length >= 100 || lines.length > 1 ? "…" : ""));
      }
    }
    return out;
  };

  /** 提交后:普通输入进历史;含密钥的账户命令不进历史,并丢弃其中的粘贴占位。 */
  const record = (text: string, secret: boolean) => {
    if (secret) {
      for (const token of pasteRef.current.keys()) if (text.includes(token)) pasteRef.current.delete(token);
    } else history.current.push(text);
    histIdx.current = -1;
  };

  /** ESC 中断后回填刚提交的文本。 */
  const refill = (text: string) => {
    set(text);
    // 让紧接着的一次 ↓ 能直接清空(复用历史导航"浏览到末尾即回到空白"的既有逻辑),不用逐字删除。
    const h = history.current;
    if (h.length && h[h.length - 1] === text) histIdx.current = h.length - 1;
  };

  /** 空闲时的编辑键:历史、光标移动、删除、补全、字符输入。 */
  const handleKey = (ch: string, key: Key) => {
    if (key.upArrow) {
      const h = history.current;
      if (h.length) {
        histIdx.current = histIdx.current < 0 ? h.length - 1 : Math.max(0, histIdx.current - 1);
        set(h[histIdx.current] ?? "");
      }
      return;
    }
    if (key.downArrow) {
      const h = history.current;
      if (histIdx.current >= 0) {
        histIdx.current++;
        if (histIdx.current >= h.length) { histIdx.current = -1; set(""); }
        else set(h[histIdx.current] ?? "");
      }
      return;
    }
    if (key.leftArrow) { setField((f) => ({ ...f, cursor: Math.max(0, f.cursor - 1) })); return; }
    if (key.rightArrow) { setField((f) => ({ ...f, cursor: Math.min(f.text.length, f.cursor + 1) })); return; }
    if (key.ctrl && ch === "a") { setField((f) => ({ ...f, cursor: 0 })); return; } // 行首
    if (key.ctrl && ch === "e") { setField((f) => ({ ...f, cursor: f.text.length })); return; } // 行尾
    if (key.ctrl && ch === "u") { setField((f) => ({ text: f.text.slice(f.cursor), cursor: 0 })); return; } // 删到行首
    if (key.ctrl && ch === "k") { setField((f) => ({ ...f, text: f.text.slice(0, f.cursor) })); return; } // 删到行尾
    if (key.ctrl && ch === "w") { // 删前一个词
      setField((f) => {
        const m = f.text.slice(0, f.cursor).match(/\s*\S+\s*$/);
        const cut = m ? m[0].length : f.cursor;
        return { text: f.text.slice(0, f.cursor - cut) + f.text.slice(f.cursor), cursor: f.cursor - cut };
      });
      return;
    }
    if (key.backspace) { backspace(); return; } // 删光标前一字符
    if (key.delete) { setField((f) => ({ ...f, text: f.text.slice(0, f.cursor) + f.text.slice(f.cursor + 1) })); return; } // 删光标处
    if (key.tab) {
      // 斜杠命令补全:输入以 / 开头且尚无空格时,Tab 补到唯一匹配(+空格)或公共前缀。
      // 候选 = 内置命令 + 可 /调用的 skill slug。
      if (field.text.startsWith("/") && !field.text.includes(" ")) {
        const cmdMatches = visibleCommands(deps.commands).map((c) => "/" + c.name).filter((cmd) => cmd.startsWith(field.text));
        const skillMatches = (deps.listInvocableSkills?.() ?? [])
          .filter((s) => slashMatches(s.slug, field.text))
          .map((s) => "/" + s.slug);
        const matches = [...cmdMatches, ...skillMatches];
        if (matches.length === 1) set(matches[0]! + " ");
        else if (matches.length > 1) {
          const cp = commonPrefix(matches);
          if (cp.length > field.text.length) set(cp);
        }
        return;
      }
      // @文件补全:把光标前的 @前缀 补成第一个匹配
      setField((f) => {
        const m = f.text.slice(0, f.cursor).match(/@(\S*)$/);
        const matches = m && deps.completeFiles ? deps.completeFiles(m[1] ?? "") : [];
        if (!m || !matches.length) return f;
        const atStart = f.cursor - m[0].length;
        const completion = "@" + matches[0] + " ";
        return { text: f.text.slice(0, atStart) + completion + f.text.slice(f.cursor), cursor: atStart + completion.length };
      });
      return;
    }
    if (ch && !key.ctrl && !key.meta) insert(ch);
  };

  // 粘贴:bracketed paste 下整段作一个字符串进来(不经 useInput),原样插入光标处、不自动提交。
  const paste = (text: string) => {
    // macOS 空粘贴:剪贴板里有图片(终端发空 bracketed paste 序列)。检测到后读取 PNG → base64 → 存占位符。
    if (process.platform === "darwin" && text.length === 0) {
      void getImageFromClipboard().then(img => {
        if (!img) return; // 剪贴板无图片,空粘贴忽略
        const id = ++pasteSeqRef.current;
        const ph = `[图片#${id}]`;
        const imgPart: ContentPart = { type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } };
        pasteRef.current.set(ph, [imgPart]);
        insert(ph);
      });
      return;
    }
    // 把图片文件拖进终端窗口(或某些粘贴方式):终端常把这类拖拽/粘贴转成"插入这个文件的绝对
    // 路径"这种纯文本 paste 事件,不走上面那条 macOS 剪贴板图片的空粘贴分支。整段路径原样当文本
    // 内联的话,一来没意义(模型看到的只是一串路径字符串,不是图片内容),二来这段路径以 "/" 开头,
    // 回车提交时会被 onSubmit 的斜杠命令判断误当成命令、报"未知命令"。这里识别"单行、去掉终端可能
    // 加的包裹引号后是一个绝对路径、扩展名像图片"的粘贴内容,当作图片处理(读文件→按 magic bytes
    // 确认真的是图片→转 base64 存进占位符,和剪贴板图片走同一套占位符机制);确认不是真图片或读取
    // 失败时,退回当作普通文本粘贴,不丢用户粘的内容。
    const trimmedForPath = text.trim().replace(/^['"]|['"]$/g, "");
    if (!trimmedForPath.includes("\n") && path.isAbsolute(trimmedForPath) && isImagePath(trimmedForPath)) {
      const pastedText = text;
      void (async () => {
        try {
          const buf = await fs.readFile(trimmedForPath);
          const mediaType = buf.length <= 5 * 1024 * 1024 ? detectImageFormat(buf) : null;
          if (mediaType) {
            const id = ++pasteSeqRef.current;
            const ph = `[图片#${id}]`;
            const imgPart: ContentPart = { type: "image_url", image_url: { url: `data:${mediaType};base64,${buf.toString("base64")}` } };
            pasteRef.current.set(ph, [imgPart]);
            insert(ph);
            return;
          }
        } catch { /* 读不了 -> 退回当文本插入 */ }
        insert(pastedText);
      })();
      return;
    }
    // 规范化换行:\r\n(Windows)和裸 \r(部分终端/来源的粘贴内容用它当行分隔,不是 \r\n)统一转 \n——
    // 不转裸 \r 的话 split("\n") 永远只有 1 段,行数永远识别成 1;而且裸 \r 在终端里不换行只把光标
    // 拉回行首,渲染出来会变成后面的行盖掉前面的行,看着像"内容不全"。在这里(粘贴入口)转好,
    // 后面无论是直接内联、折叠成占位符,还是存进 pasteRef 供提交展开,用的都是干净的 \n。
    text = text.replace(/\r\n?/g, "\n");
    // 大段粘贴(>280 字符或 >6 行)折叠成占位符,全文存 pasteRef,提交时展开;小段照常内联。
    let ins = text;
    const withoutTrailingNl = text.replace(/\n+$/, ""); // 去末尾换行(避免多算一行);空串算 0 行。
    const lineCount = withoutTrailingNl ? withoutTrailingNl.split("\n").length : 0;
    if (text.length > 280 || lineCount > 6) {
      const id = ++pasteSeqRef.current;
      ins = t("ui.paste.placeholder", id, lineCount);
      pasteRef.current.set(ins, text);
    }
    // 运行中也允许粘贴(可随后回车排队 steering)。
    insert(ins);
  };

  return { field, setField, set, insert, backspace, expandPastes, pastePreview, record, refill, handleKey, paste };
}
