import { t } from "../../i18n/i18n.js";
import type { ChoiceMeta } from "../../tools/types.js";

// AskUserQuestion 结构化选择:选项去重与布局(选项行之后附"完成/自己输入/先讨论"等固定行)。

export interface ChoiceState {
  question: string;
  options: string[];
  details: (string | undefined)[];
  header?: string;
  progress?: string;
  multi: boolean;
  resolve: (s: string) => void;
}

// 剥离选项开头模型自带的枚举记号(A) / A. / A、 / 1) / 1. 等),避免和界面自动编号(1. 2. 3.)叠成「1. A) …」。
// 仅作展示用;返回给模型的值仍是原始选项串。要求字母/1-2位数字后紧跟分隔符,故「A and B」「go.mod」「C++」不会误删。
export const stripEnum = (s: string): string => s.replace(/^\s*(?:[A-Za-z]|\d{1,2})[).、:：）]\s*/, "");

// 去重:剔掉模型误写的"其他/先讨论/完成"——这几项 dao 会自动追加,否则会重复(如两个"先讨论一下")。
// 纯字符串精确匹配拦不住模型的同义改写(如"以上都不是"/"None of the above"),
// 故额外收一批已知常见变体做精确匹配(非模糊/子串,避免误伤真实业务选项)。
const norm = (s: string) => s.trim().replace(/^\d+[.、)]\s*/, "").toLowerCase();
const KNOWN_VARIANTS = [
  "其他", "其它", "以上都不是", "以上都不对", "都不是", "自定义", "自己输入", "手动输入",
  "other", "none of the above", "none of these", "something else", "custom",
];

export function buildChoice(question: string, options: string[], multi: boolean | undefined, meta: ChoiceMeta | undefined, resolve: (s: string) => void): ChoiceState {
  const reserved = new Set([t("ui.choice.fill"), t("ui.choice.discuss"), t("ui.choice.done"), ...KNOWN_VARIANTS].map(norm));
  const keep = options.map((o, i) => [o, meta?.details?.[i]] as const).filter(([o]) => !reserved.has(norm(o)));
  return { question, options: keep.map(([o]) => o), details: keep.map(([, d]) => d), header: meta?.header, progress: meta?.progress, multi: !!multi, resolve };
}

// 选项行之后的固定行。多选多出一行"✓ 完成"用于提交(正常项上回车=勾选,故需要独立的提交入口)。
export function choiceLayout(choice: Pick<ChoiceState, "options" | "multi">) {
  const nOpt = choice.options.length;
  const extras = choice.multi
    ? [t("ui.choice.done"), t("ui.choice.fill"), t("ui.choice.discuss")]
    : [t("ui.choice.fill"), t("ui.choice.discuss")];
  return {
    nOpt,
    extras,
    total: nOpt + extras.length,
    doneRowIdx: choice.multi ? nOpt : -1,
    fillIdx: nOpt + (choice.multi ? 1 : 0),
    discussIdx: nOpt + (choice.multi ? 2 : 1),
  };
}
