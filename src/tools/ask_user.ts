import { z } from "zod";
import { defineTool, type ToolContext } from "./types.js";
import { t } from "../i18n/i18n.js";

const questionSchema = z.object({
  question: z.string().describe("问题"),
  header: z.string().optional().describe("简短标签(≤12 字符)"),
  options: z.array(z.object({
    label: z.string().describe("选项文字(1–5 个词)"),
    description: z.string().optional().describe("选了会怎样"),
  })).min(2).optional().describe("选项;不给就是开放式问题"),
  multiSelect: z.boolean().optional().describe("允许多选"),
});

type Question = z.infer<typeof questionSchema>;

export const askUserTool = defineTool({
  name: "AskUserQuestion",
  description:
    "向用户提问并等待回答;只在缺关键信息、又无法自己查到时用。一次 1–4 题,逐题弹出。" +
    "有推荐项就放第一个,label 末尾加「(推荐)」;答案可多选时必须设 multiSelect:true。" +
    "系统会自动追加「自己输入」和「先讨论一下」,不要自己写类似选项。用户选「先讨论一下」表示先别推进。",
  descriptionEn:
    "Ask the user and wait for the answer; only when critical information is missing and you can't find it yourself. 1–4 questions, shown one at a time. " +
    "Put a recommended option first and end its label with \"(Recommended)\"; set multiSelect:true whenever more than one answer can apply. " +
    "\"Type my own\" and \"Discuss first\" are added automatically — don't add similar options. If the user picks \"Discuss first\", don't proceed yet.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    questions: z.array(questionSchema).min(1).max(4),
  }),
  handler: async (args, ctx) => {
    if (!ctx.ask) throw new Error("当前环境不支持向用户提问(ask 未配置)");
    const qs = args.questions;
    if (qs.length === 1) return askOne(ctx, qs[0]!);

    const discussValue = t("ui.choice.discussValue");
    const results: string[] = [];
    let discussed = false;
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i]!;
      const tag = `[${i + 1}. ${q.question}]`;
      if (discussed) {
        // 用户已要求先讨论:后续题不再问,但标注"未问",让模型知道讨论后还要补问。
        results.push(`${tag} (未问——用户要求先讨论)`);
        continue;
      }
      const answer = await askOne(ctx, q, `${i + 1}/${qs.length}`);
      discussed = answer === discussValue;
      results.push(`${tag} ${discussed ? "⚠ 用户想先讨论一下,先别急着定方向。" : answer}`);
    }
    return results.join("\n");
  },
});

// 有选项且有选择器 → 结构化选择(只传 label,说明另传);否则开放式输入。
async function askOne(ctx: ToolContext, q: Question, progress?: string): Promise<string> {
  const raw = q.options && ctx.askChoice
    ? await ctx.askChoice(q.question, q.options.map((o) => o.label), q.multiSelect, {
      header: q.header,
      progress,
      details: q.options.map((o) => o.description),
    })
    : await ctx.ask!(q.options ? `${q.question}(选项:${q.options.map((o) => o.label).join(" / ")})` : q.question);
  return raw.trim() || "(用户未回答)";
}
