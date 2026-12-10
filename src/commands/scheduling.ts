import { findCommand, type SlashCommand } from "./slash.js";

/**
 * 只有会改写对话历史、换会话或换模型/账户的命令(命令表里 pauses 标记),才需要先停下当前回合与后台等待。
 * 其余命令(只读查询、模式/语言/主题开关、提交提示词的技能命令、未知命令)都不打断等待:
 * 提示词类命令经调度器排队,开关只影响之后的请求。pauses: "withArgs" 的命令无参只是列表/查看。
 */
export function commandNeedsPause(input: string, commands: SlashCommand[]): boolean {
  const match = /^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!match) return false;
  const [, name, args] = match;
  const pauses = findCommand(commands, name!)?.pauses;
  return pauses === true || (pauses === "withArgs" && !!args?.trim());
}
