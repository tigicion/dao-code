// 斜杠命令:单一命令表 + 分发器。Ink 与非 TTY 两条路径共用,/help 与补全都由命令表生成。
// 分发顺序:命令表(含内置 prompt 命令) → 自定义命令(.dao/commands) → 可 /调用的技能 → 未知命令提示。
import type { Session } from "../session/session.js";
import type { SessionStore } from "../session/log.js";
import type { SessionScheduler } from "../agent/session_scheduler.js";
import type { TaskManager } from "../agent/tasks.js";
import type { BackgroundRuntime } from "../agent/background_runtime.js";
import type { processManager } from "../tools/process_manager.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolContext } from "../tools/types.js";
import type { ApiTool } from "../client/types.js";
import type { McpManager } from "../mcp/mcp.js";
import type { PermissionGate } from "../permissions/gate.js";
import type { PermissionMode, PermissionsConfig } from "../permissions/settings.js";
import type { SkillSwitches } from "../skills/registry.js";
import type { Skill } from "../skills/skills.js";
import type { HookSpec } from "../hooks/hooks.js";
import type { PluginInfo } from "../plugins.js";
import type { Provider } from "../config/profiles.js";
import type { TranscriptItem } from "../tui/app/types.js";
import type { Lang } from "../i18n/i18n.js";
import { t } from "../i18n/i18n.js";
import { findSkill, userSkillPrompt } from "../skills/skills.js";
import { expandCommand, type CustomCommand } from "./custom.js";
import { BUILTIN_COMMANDS, runBuiltinCommand } from "./builtin.js";
import { sessionCommands } from "./session_cmds.js";
import { infoCommands } from "./info_cmds.js";
import { settingsCommands } from "./settings_cmds.js";

export interface CommandResult {
  handled: boolean;
  output?: string;
  exit?: boolean;
  compact?: boolean;
  prompt?: string; // 展开成 prompt 跑一个回合(内置 prompt 命令 / 自定义命令 / 技能 / /goal <目标>)
  clearTranscript?: boolean; // /rewind /resume:已改写 session.messages,App 应清空可视 transcript
  resumeItems?: TranscriptItem[]; // /resume:重放的末段对话
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  help: string; // i18n 键(cmd.<name>)
  /** true:执行前先停下当前回合与后台等待;"withArgs":仅带参数时(无参只是列表/查看)。 */
  pauses?: boolean | "withArgs";
  /** 不进 /help 与补全菜单(兼容入口)。 */
  hidden?: boolean;
  run(args: string, line: string): Promise<CommandResult>;
}

export interface SlashCommands {
  dispatch(line: string): Promise<CommandResult>;
  list(): SlashCommand[];
}

/** 命令运行期可变状态:读写都落回组合根的局部变量。 */
export interface SlashState {
  store: SessionStore;
  sessionTitle: string | undefined;
  taskTitle: string | undefined;
  exitSessionId: string | undefined;
  yolo: boolean;
  longTask: boolean;
  contextWindow: number;
  contextWindowManuallySet: boolean;
  keepBackgroundOnExit: boolean;
  readonly keySource: string;
  readonly activeProfile: string;
  readonly profileNames: string[];
}

export interface SlashDeps {
  state: SlashState;
  session: Session;
  scheduler: SessionScheduler;
  persist(): void;
  bindStore(store: SessionStore): Promise<void>;
  workspaceRoot: string;
  sessionsDir: string;
  systemPrompt: string;
  lang: Lang;
  cfg: { apiKey: string; baseUrl: string; model: string };
  taskManager: TaskManager;
  backgroundRuntime: BackgroundRuntime;
  processManager: typeof processManager;
  registry: ToolRegistry;
  apiTools: ApiTool[];
  mcp: McpManager;
  mcpConfigFiles: string[];
  ctx: ToolContext;
  contextTokens(): number;
  skillSwitches: SkillSwitches;
  applySkillChanges(): void;
  skills: Skill[];
  customCommands: Map<string, CustomCommand>;
  noMemory: boolean;
  memoryDir: string;
  gate: PermissionGate;
  ruleSources: Map<string, string>;
  loadedPerms: PermissionsConfig;
  getMode(): PermissionMode;
  installedPlugins: PluginInfo[];
  diskSkills: Skill[];
  hooks: HookSpec[];
  modelCommand(line: string): Promise<CommandResult>;
  recoveryCommand(line: string): Promise<string | undefined>;
  accounts: {
    list(): { name: string; active: boolean; detail: string }[];
    add(key: string, name: string | undefined, provider: Provider): Promise<{ ok: boolean; name?: string; reason?: string }>;
    remove(name: string): Promise<boolean>;
    switchTo(name: string): Promise<boolean>;
    reasonText(reason?: string): string;
  };
}

// 补全菜单与 /help 的展示顺序。
const ORDER = [
  "model", "mode", "skills", "init", "context", "context-window", "tasks", "mcp", "diff", "doctor",
  "review", "security-review", "hooks", "agents", "files", "memory", "permissions", "resume",
  "rewind", "branch", "rename", "export", "copy", "btw", "config", "effort", "status", "plugin",
  "account", "simplify", "remember", "debug-session", "skillify", "batch",
  "loop", "theme", "lang", "bypass", "goal", "clear", "compact", "cost", "session",
  "audit", "help", "exit", "recovery", "coordinator",
];

/** 命令名只允许 [a-zA-Z0-9:_-];含 / . 等字符的(如文件路径)不是命令。 */
function looksLikeCommand(name: string): boolean {
  return /^[a-zA-Z0-9:_-]+$/.test(name);
}

/** 按名或别名找命令。 */
export function findCommand(commands: SlashCommand[], name: string): SlashCommand | undefined {
  return commands.find((c) => c.name === name || c.aliases?.includes(name));
}

export function createSlashCommands(deps: SlashDeps): SlashCommands {
  // 内置 prompt 命令:展开成 prompt 跑一回合(缺参给用法)。
  const promptCommands: SlashCommand[] = Object.keys(BUILTIN_COMMANDS).map((name) => ({
    name,
    help: `cmd.${name}`,
    run: async (args) => ({ handled: true, ...runBuiltinCommand(name, args)! }),
  }));
  const help: SlashCommand = {
    name: "help",
    help: "cmd.help",
    run: async () => ({
      handled: true,
      output: [t("slash.helpHeader"), ...table.filter((c) => !c.hidden).map((c) => `  /${c.name}  ${t(c.help)}`)].join("\n"),
    }),
  };
  const byName = new Map<string, SlashCommand>();
  for (const c of [...sessionCommands(deps), ...infoCommands(deps), ...settingsCommands(deps), ...promptCommands, help]) {
    if (byName.has(c.name)) throw new Error(`duplicate slash command: ${c.name}`);
    byName.set(c.name, c);
  }
  const table = ORDER.map((name) => {
    const c = byName.get(name);
    if (!c) throw new Error(`slash command missing from table: ${name}`);
    return c;
  });
  if (table.length !== byName.size) throw new Error("slash command not placed in ORDER");

  return {
    list: () => table,
    async dispatch(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("/")) return { handled: false };
      const parts = trimmed.slice(1).split(/\s+/);
      const name = parts[0] ?? "";
      // 防御:命令名含 / . 等非法字符(如 /Users/xxx/a.png)-> 不是命令,当普通文本。
      if (!looksLikeCommand(name)) return { handled: false };
      const args = parts.slice(1).join(" ");
      const cmd = findCommand(table, name);
      if (cmd) return cmd.run(args, line);
      // 自定义命令:/name [args] → 展开成 prompt 跑一个回合。
      const custom = deps.customCommands.get(name);
      if (custom) return { handled: true, prompt: expandCommand(custom.body, args) };
      // 通用技能手动调用:/<slug> → 把 user-invocable 技能正文当 prompt 跑一回合。
      const sk = findSkill(deps.skills, name, { user: true });
      if (sk) return { handled: true, prompt: userSkillPrompt(sk, args) };
      return { handled: true, output: t("slash.unknown", name) };
    },
  };
}
