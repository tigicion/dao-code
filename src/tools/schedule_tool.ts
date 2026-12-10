import { z } from "zod";
import { defineTool } from "./types.js";
import { scheduleAdd, scheduleList, scheduleRemove } from "../schedule.js";

// 让"每天/每隔…自动跑/提醒…"这类自然语言能路由到本地定时(OS crontab + headless dao)。
// 与操作员命令 `dao schedule` 共用 schedule.ts;写 crontab 有副作用,故 exec + 需审批。
export const scheduleTool = defineTool({
  name: "Schedule",
  description:
    "用户要「每天/每隔…自动做某事」时用:写系统 crontab,到点在当前工作区无人值守跑一次 dao 执行 prompt(输出在 ~/.dao/schedule.log)。add 需 cron(如 '0 9 * * *')和 prompt;remove 需 index。到点时没人批准操作,只安排不需审批的事,或先和用户确认。",
  descriptionEn:
    "Manage local scheduled tasks (writes the system crontab; at each time it runs dao unattended in this workspace with the prompt, output to ~/.dao/schedule.log). Use when the user wants something done automatically every day / every N hours. action=add needs cron (5 fields, e.g. '0 9 * * *') and prompt; list lists; remove needs index. Nobody can approve actions when it fires, so schedule only work that needs no approval, or confirm with the user first.",
  capability: "exec",
  approval: "required",
  schema: z.object({
    action: z.enum(["add", "list", "remove"]).describe("add 添加 / list 列出 / remove 删除"),
    cron: z.string().optional().describe("add:5 字段 cron,如 '0 9 * * *'(每天 9 点)"),
    prompt: z.string().optional().describe("add:到点要跑的 prompt"),
    index: z.number().int().min(1).optional().describe("remove:list 里的序号"),
  }),
  handler: async (args, ctx) => {
    let out = "";
    const w = (s: string) => { out += s; };
    if (args.action === "add") {
      if (!args.cron || !args.prompt) return "add 需要 cron(5 字段)和 prompt。";
      await scheduleAdd(args.cron, args.prompt, ctx.workspaceRoot, process.execPath, w);
    } else if (args.action === "list") {
      await scheduleList(w);
    } else {
      if (args.index == null) return "remove 需要 index(先 list 看序号)。";
      await scheduleRemove(args.index, w);
    }
    return out.trim() || "(完成)";
  },
});
