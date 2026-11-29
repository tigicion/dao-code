/**
 * 只有会改写对话历史、换会话或换模型/账户的命令,才需要先停下当前回合与后台等待。
 * 其余命令(只读查询、模式/语言/主题开关、提交提示词的技能命令、未知命令)都不打断等待:
 * 提示词类命令经调度器排队,开关只影响之后的请求。
 */
const PAUSING_COMMANDS = new Set([
  "clear", "compact", "rewind", "restore", "branch", "btw", "goal", "coordinator",
  "model", "account", "accounts", "task",
  // 退出前先停下当前回合,工具批次不会写进已关闭的存储,等待状态也按暂停保存。
  "exit", "quit",
]);
/** 无参数时只是列表/查看,带参数才会切换或写入。 */
const PAUSING_WITH_ARGS = new Set(["resume", "recovery"]);

export function commandNeedsPause(input: string): boolean {
  const match = /^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!match) return false;
  const [, name, args] = match;
  if (PAUSING_COMMANDS.has(name!)) return true;
  return PAUSING_WITH_ARGS.has(name!) && !!args?.trim();
}
