// App 渲染用的纯函数(可单测),与 Ink 组件解耦。
import { displayWidth } from "../width.js";

// 截断:超过 max 只留前 max 项,返回隐藏数(verbose 传 Infinity 全显)。泛型,行/diff 行通用。
export function clampLines<T>(lines: T[], max: number): { shown: T[]; hidden: number } {
  if (lines.length <= max) return { shown: lines, hidden: 0 };
  return { shown: lines.slice(0, max), hidden: lines.length - max };
}

export type TodoStatus = "pending" | "in_progress" | "completed";
export interface TodoItem {
  status: TodoStatus;
  content: string;
}

const ICON_STATUS: Record<string, TodoStatus> = { "☐": "pending", "▶": "in_progress", "☑": "completed" };

// 解析 TodoWrite 的结果文本(每行 "图标 内容")成清单项,供复选框渲染。
export function parseTodoResult(content: string): TodoItem[] {
  const out: TodoItem[] = [];
  for (const line of content.split("\n")) {
    const m = /^([☐▶☑])\s+(.*)$/.exec(line.trim());
    if (m) out.push({ status: ICON_STATUS[m[1]!]!, content: m[2]! });
  }
  return out;
}

// 取末 n 行(流式动态区用,完成后整段会以 markdown 提交进 Static)。
// 取字符串末尾、【软换行后】不超过 n 个可见行的部分。
// 关键:动态区限高按【视觉行】算——一条逻辑长行在窄终端会折成 ceil(宽/列) 个视觉行。
// 只数 \n(旧实现)会漏算软换行,长行溢出动态区 → 触发 <Static> 重画 → 整屏闪 + 太极闪现。
// 从末尾往回累积视觉行,够 n 即停;命中上限时行首补 "…" 提示有截断。
export function tail(s: string, n: number, cols = 80): string {
  const w = Math.max(1, cols);
  const rowsOf = (ln: string) => Math.max(1, Math.ceil(displayWidth(ln) / w));
  const all = s.split("\n");
  let rows = 0;
  let i = all.length;
  while (i > 0) {
    const next = rows + rowsOf(all[i - 1]!);
    if (next > n) break;
    rows = next;
    i--;
  }
  if (i <= 0) return s; // 全部放得下
  return "…\n" + all.slice(i).join("\n");
}
