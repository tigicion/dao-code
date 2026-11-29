// 停止一个后台任务:子代理 / Monitor 走 taskManager.cancel,后台 shell 走 processManager.kill(杀整个进程组)。
// approval=auto:清理的是已经批准过、正在跑的工作。停止不会撤销它已经做过的文件改动。
import { z } from "zod";
import { defineTool } from "./types.js";
import { processManager } from "./process_manager.js";
import { msg } from "./lang.js";

export const jobStopTool = defineTool({
  name: "JobStop",
  description:
    "停止一个后台任务(子代理、Monitor 或 Bash background=true 的进程)。发出的是取消请求,执行器确认退出后状态才变为 canceled;已结束的任务调用无效。" +
    "只停止它继续运行,不撤销它已做的文件改动。用户说不用跑了、或发现任务跑偏/起错命令时使用,别让它白白占用资源。",
  descriptionEn:
    "Stop a background job (subagent, Monitor, or Bash background=true process). This sends a cancellation request; the status becomes canceled once the executor confirms exit; no-op for finished jobs. " +
    "It only stops further work and does not undo file changes already made. Use it when the user says to stop, or a job has gone off track or was started with the wrong command.",
  capability: "exec",
  approval: "auto",
  schema: z.object({
    id: z.string().min(1).describe("任务 id"),
  }),
  handler: async (args, ctx) => {
    const tm = ctx.taskManager;
    if (tm?.get(args.id)) {
      return tm.cancel(args.id)
        ? msg(`已请求停止 ${args.id},等待执行器确认。`, `Requested stop of ${args.id}; waiting for the executor to confirm.`)
        : msg(`${args.id} 已结束或正在停止,未生效。`, `${args.id} has already finished or is stopping; nothing done.`);
    }
    if (processManager.list().some((p) => p.id === args.id)) {
      const recovery = await processManager.kill(args.id);
      const base = msg(`已请求终止 ${args.id};执行器退出后才确认 canceled。`, `Requested termination of ${args.id}; canceled is confirmed only after executor exit.`);
      return recovery ? `${base}\n${recovery}` : base;
    }
    return msg(`未找到后台任务 ${args.id}。`, `No background job ${args.id}.`);
  },
});
