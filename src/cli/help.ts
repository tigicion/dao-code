import type { Lang } from "../i18n/i18n.js";

// 命令行参数表:help 文案、未知参数检查都从这里取,新增参数只改一处。
const BOOL_FLAGS = [
  "--yolo", "--goal", "--task", "--coordinator", "--eval", "--verbose", "--debug",
  "--no-memory", "--no-skills", "--no-mcp", "--no-hooks", "--no-project-instructions", "--no-web",
  "--help", "-h", "--version", "-v",
];
const VALUE_FLAGS = ["--api-key", "--provider", "--model", "--allow", "--add-dir", "--permission-mode", "--mcp-config", "--append-system-prompt-file"];
const OPTIONAL_VALUE_FLAGS = ["--continue", "-c"]; // 可选跟一个会话 id
const KNOWN = new Set([...BOOL_FLAGS, ...VALUE_FLAGS, ...OPTIONAL_VALUE_FLAGS]);

export function isHelpRequest(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h") || (args.length === 1 && args[0] === "help");
}

// 返回第一个不认识的 --xxx 参数。不检查单横线 token:多词提示词里常有 "-la" 这类普通文本。
export function findUnknownFlag(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUE_FLAGS.includes(a)) { i++; continue; }
    if (OPTIONAL_VALUE_FLAGS.includes(a)) { if (args[i + 1] && !args[i + 1]!.startsWith("-")) i++; continue; }
    if (a.startsWith("--") && a.length > 2 && !/\s/.test(a) && !KNOWN.has(a)) return a;
  }
  return undefined;
}

const ZH = (v: string) => `dao-code v${v} —— 终端编程助手

用法
  dao                      进入交互会话
  dao "<任务>"             一次性运行任务后退出(headless)
  dao [子命令]             见下方「子命令」

会话
  -c, --continue [id]      续写最近一个会话,或指定 id 的会话
  --goal                   长任务自主模式:自动批准、连续推进、分阶段编排
  --yolo                   启动即自动批准(灾难命令仍需确认)
  --model <名>             指定模型
  --provider <名>          指定 provider(deepseek/volcengine/qianfan/zhipu/openai/minimax)
  --api-key <key>          临时使用此 key(不落盘)
  --mcp-config <文件>      本次会话额外加载的 MCP 配置(mcpServers),可重复
  --append-system-prompt-file <文件>
                           本次会话追加到系统提示末尾的内容

权限
  --allow <规则>           放行规则,如 "Bash(npm test)",可重复
  --add-dir <目录>         额外允许访问的目录,可重复
  --permission-mode <模式> default | yolo

隔离(评测/排查用)
  --eval                   等价于 --no-memory --no-skills --no-mcp --no-project-instructions --no-web
  --no-memory              不加载记忆
  --no-skills              不加载技能、自定义子代理与命令
  --no-mcp                 不连接 MCP server
  --no-hooks               不运行 hooks
  --no-project-instructions 不加载 DAO.md 等项目指令
  --no-web                 关闭 WebSearch/WebFetch

诊断
  --verbose, --debug       输出调试信息
  -v, --version            显示版本
  -h, --help               显示本帮助

子命令
  dao trust                信任当前目录(加载其 .dao/settings.json 与 hooks)
  dao schedule add "<cron>" "<任务>" | list | remove <n>
                           用系统 crontab 定时跑 headless 任务
  dao plugin add <git-url|路径> | list | remove <名>
  dao skill add <git-url|路径> [--user|--project]

运行中输入 /help 查看斜杠命令。
`;

const EN = (v: string) => `dao-code v${v} — terminal coding agent

Usage
  dao                      start an interactive session
  dao "<task>"             run one task headless and exit
  dao [subcommand]         see "Subcommands" below

Session
  -c, --continue [id]      resume the latest session, or the given id
  --goal                   long-task autonomous mode: auto-approve, keep going, staged orchestration
  --yolo                   start with auto-approve (catastrophic commands still ask)
  --model <name>           model to use
  --provider <name>        provider (deepseek/volcengine/qianfan/zhipu/openai/minimax)
  --api-key <key>          use this key for this run only (not saved)
  --mcp-config <file>      extra MCP config (mcpServers) for this session, repeatable
  --append-system-prompt-file <file>
                           append the file's content to the system prompt for this session

Permissions
  --allow <rule>           allow rule, e.g. "Bash(npm test)"; repeatable
  --add-dir <dir>          extra directory to allow; repeatable
  --permission-mode <mode> default | yolo

Isolation (evals/debugging)
  --eval                   same as --no-memory --no-skills --no-mcp --no-project-instructions --no-web
  --no-memory              don't load memory
  --no-skills              don't load skills, custom subagents or commands
  --no-mcp                 don't connect MCP servers
  --no-hooks               don't run hooks
  --no-project-instructions don't load DAO.md project instructions
  --no-web                 disable WebSearch/WebFetch

Diagnostics
  --verbose, --debug       print debug output
  -v, --version            print version
  -h, --help               print this help

Subcommands
  dao trust                trust this directory (load its .dao/settings.json and hooks)
  dao schedule add "<cron>" "<task>" | list | remove <n>
                           run headless tasks on a schedule via the system crontab
  dao plugin add <git-url|path> | list | remove <name>
  dao skill add <git-url|path> [--user|--project]

Type /help inside a session for slash commands.
`;

export function helpText(lang: Lang, version: string): string {
  return lang === "zh" ? ZH(version) : EN(version);
}
