import { z } from "zod";
import { defineTool } from "./types.js";
import { todoStore, type TodoStatus } from "./todo_store.js";
import { msg } from "./lang.js";

const ICON: Record<TodoStatus, string> = {
  pending: "☐",
  in_progress: "▶",
  completed: "☑",
};

// 全部完成且 ≥3 项时提醒一句:自述"完成"不等于验证过,别看着清单全勾就直接收尾报告。
// 参考 CC 的 TodoWrite "全 done 触发 verification nudge" 机制,在这个具体时刻(清单从有
// 未完成变成全部完成)打个岔。
function completionNudge(todos: { status: TodoStatus }[]): string {
  if (todos.length < 3 || !todos.every((t) => t.status === "completed")) return "";
  return msg(
    "\n\n(清单已全部勾完——这不是完成的信号,只是你自己的进度记录。收尾前必须逐条对照" +
      "【任务原文本身】核实证据,不是这份清单——清单条目是你自己写的,勾完不代表已经对照过" +
      "原文的具体条款。非琐碎改动额外派 verify 子代理独立验证。)",
    "\n\n(All items checked off — this is not a completion signal, only your own progress record. Before wrapping up, " +
      "walk through the ORIGINAL TASK TEXT itself and verify evidence clause by clause, not this checklist — these items " +
      "are your own wording; checking them off doesn't mean you cross-checked the task's actual clauses. For non-trivial " +
      "changes also dispatch a verify subagent.)",
  );
}

export const todoWriteTool = defineTool({
  name: "TodoWrite",
  description:
    "维护任务清单,每次传完整列表(不是增量,少传的项会被删掉)。三步以上的任务主动用;同一时刻最多一个 in_progress,做完一步立刻标 completed。每项要能一步验证;计划变了就改内容,不只改状态。",
  descriptionEn:
    "Maintain the task list; send the full list every call (not a patch — omitted items are deleted). Use it for tasks of three or more steps; at most one item in_progress; mark each completed as soon as it's done. Make each item verifiable in one step; when new information changes the plan, rewrite the items, not just their status.",
  capability: "read",
  approval: "auto",
  schema: z.object({
    todos: z
      .array(
        z.object({
          content: z.string().describe("祈使式描述,如 'Run tests'"),
          status: z.enum(["pending", "in_progress", "completed"]),
          activeForm: z.string().optional().describe("进行时描述,如 'Running tests'"),
        }),
      )
      .describe("完整任务列表"),
  }),
  handler: async (args) => {
    const inProgress = args.todos.filter((t) => t.status === "in_progress").length;
    if (inProgress > 1) {
      throw new Error(`同一时刻最多一个 in_progress,当前有 ${inProgress} 个`);
    }
    todoStore.set(args.todos);
    if (args.todos.length === 0) return "(任务清单已清空)";
    return args.todos.map((t) => `${ICON[t.status]} ${t.activeForm ?? t.content}`).join("\n") + completionNudge(args.todos);
  },
});
