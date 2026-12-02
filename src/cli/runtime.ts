// 运行时装配:工具注册、MCP/LSP、技能/子代理/hooks、权限闸门、ToolContext、审计 sink、压缩与主回合。
// 交互与 headless 两条运行路径共用同一个 Runtime;路径各自只管渲染、会话存储与退出提示。
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { recoverBackground, repairToolPairs } from "../session/recovery.js";
import { loadState, type SessionStore } from "../session/log.js";
import { BackgroundStore } from "../session/background_store.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import type { SessionScheduler } from "../agent/session_scheduler.js";
import type { TurnOutcome } from "../agent/background_types.js";
import type { TurnEvents } from "../tui/render.js";
import { contextWindowFor, outputLimitFor, rememberKnownModels, type ProfilesConfig, type ResolvedCredential } from "../config/profiles.js";
import { createModelsDevSource } from "../config/models_dev.js";
import { MODELS_DEV_SEED } from "../data/models_dev_seed.js";
import { streamChat, isContextLengthError } from "../client/client.js";
import { runTurn } from "../agent/loop.js";
import { executeToolCalls } from "../tools/execute.js";
import { ToolRegistry } from "../tools/registry.js";
import { readFileTool } from "../tools/read_file.js";
import { writeFileTool } from "../tools/write_file.js";
import { editFileTool } from "../tools/edit_file.js";
import { scheduleTool } from "../tools/schedule_tool.js";
import { loadPlugins, pluginsRoot, pluginComponentDirs } from "../plugins.js";
import { loadProjectInstructions } from "../project_doc.js";
import { readGitHead } from "../git_head.js";
import { execShellTool } from "../tools/exec_shell.js";
import { jobOutputTool } from "../tools/job_output.js";
import { jobStopTool } from "../tools/job_stop.js";
import { grepFilesTool } from "../tools/grep_files.js";
import { fileSearchTool } from "../tools/file_search.js";
import { askUserTool } from "../tools/ask_user.js";
import { fetchUrlTool } from "../tools/fetch_url.js";
import { webSearchTool } from "../tools/web_search.js";
import { todoWriteTool } from "../tools/todo_write.js";
import { runAgent } from "../agent/runAgent.js";
import { getLang } from "../i18n/i18n.js";
import type { CliOptions } from "./args.js";
import { createTaskManager } from "../agent/tasks.js";
import { createForegroundRegistry } from "../tui/foreground_registry.js";
import { loadAgentDefs, type AgentDef } from "../agent/agent_defs.js";
import { BUNDLED_AGENTS } from "../agent/bundled_agents.js";
import { formatAgentLine } from "../agent/agent_prompt.js";
import { runDiagnosticsCmd, detectDiagnosticsCmd } from "../tools/diagnostics.js";
import { maybeCleanup } from "../agent/cleanup.js";
import { maybeCheckUpdate } from "../config/update_check.js";
import { notify } from "../tui/notifier.js";
import { acquireWakeLock } from "../tui/wakelock.js";
import { loadCustomCommands, type CustomCommand } from "../commands/custom.js";
import { loadSkills, callName, skillCatalogLines, skillsSection, type Skill } from "../skills/skills.js";
import { BUNDLED_SKILLS } from "../skills/bundled.js";
import { createSkillSwitches, syncSkills, type SkillScope } from "../skills/registry.js";
import { skillTool } from "../tools/skill.js";
import { toolSearchTool, shouldRegisterToolSearch } from "../tools/tool_search.js";
import { loadHooks, runHooks } from "../hooks/hooks.js";
import { loadMcpConfig, McpManager, type ElicitHandler } from "../mcp/mcp.js";
import { loadLspConfig } from "../lsp/config.js";
import { LspManager } from "../lsp/manager.js";
import { lspTool } from "../tools/lsp.js";
import { processManager } from "../tools/process_manager.js";
import { agentTool } from "../tools/agent.js";
import type { ApprovalPrompt } from "../approval/types.js";
import { makeApprovalPrompt } from "../approval/stdin_prompt.js";
import { PermissionGate } from "../permissions/gate.js";
import { memoryDirFor, ensureMemoryDir, loadMemoryIndex } from "../memory/memory_dir.js";
import { loadPermissions, mergePermissions, appendPermissionSync, enterpriseSettingsPath, type PermissionMode } from "../permissions/settings.js";
import { buildSystemPrompt } from "../prompt/system_prompt.js";
import { Session } from "../session/session.js";
import { createCacheAuditSink, type CacheAuditSink } from "../session/cache_audit.js";
import { createToolAuditSink } from "../tools/tool_audit.js";
import { createPermAuditSink } from "../permissions/perm_audit.js";
import { createSkillAuditSink, type SkillAuditSink } from "../skills/skill_audit.js";
import type { SlashDeps, SlashState } from "../commands/slash.js";
import { createCompactor, compactThreshold, estimateTokens, type CompactReason } from "../agent/compact.js";
import { todoStore, formatTodos } from "../tools/todo_store.js";
import type { ToolContext, ChoiceMeta } from "../tools/types.js";
import { createAccountOps, type AccountOps, type AccountStorage } from "./accounts.js";
import { createExtractor, createSummarizer } from "./side_models.js";
import { pauseOnInterrupt } from "./interrupt.js";
import type { LineReader } from "./line_reader.js";

/** 命令、回合与 UI 共享的可变状态;只此一份,斜杠命令直接读写。 */
export interface RuntimeState extends SlashState {
  keySource: string;
  profilesCfg: ProfilesConfig;
  /** 当前运行路径的调度器(退出时关闭)。 */
  scheduler?: SessionScheduler;
}

/** 启动阶段(凭证/信任/引导)已确定、装配需要的东西。 */
export interface BootContext {
  workspaceRoot: string;
  profilesCfg: ProfilesConfig;
  storage: AccountStorage;
  trustProject: boolean;
  lines: LineReader;
}

export interface MainTurnOptions {
  write: (s: string) => void;
  events?: TurnEvents;
  signal?: AbortSignal;
  onBoundary?: () => Promise<boolean>;
  onCheckpoint?: () => void | Promise<void>;
}

export interface InkUi {
  approvalPrompt: ApprovalPrompt;
  askUser: (q: string) => Promise<string>;
  askChoice: (q: string, opts: string[], multi?: boolean, meta?: ChoiceMeta) => Promise<string>;
}

export interface Runtime extends Omit<SlashDeps, "state" | "scheduler" | "persist"> {
  opts: CliOptions;
  state: RuntimeState;
  accounts: AccountOps;
  cfg: { apiKey: string; baseUrl: string; model: string; provider: ResolvedCredential["provider"] };
  lspManager: LspManager;
  runMainTurn(o: MainTurnOptions): Promise<TurnOutcome>;
  compactSession(reason: CompactReason): Promise<{ before: number; after: number; note?: string }>;
  /** SessionStart 注入:resume 替换 session.messages 之后、首个回合之前调用(幂等)。 */
  injectSessionStart(): Promise<void>;
  /** UserPromptSubmit 裁决:可阻断本次提交,或把命令输出作上下文注入。 */
  gateUserPrompt(text: string): Promise<{ blocked: boolean; reason?: string; additionalContext?: string }>;
  skillOps: {
    list(): { name: string; on: boolean; source: string; detail: string }[];
    setEnabled(name: string, on: boolean): void;
    batch(scope: SkillScope, on: boolean): void;
    invocable(): { slug: string; description: string }[];
    /** 每条用户消息前重扫技能目录,增删照开关变化通知模型。 */
    refresh(): Promise<void>;
    /** 新一轮用户消息:关联本轮技能加载审计。 */
    nextRound(): void;
  };
  /** Ink 挂载后注册审批/提问模态(未注册则回退 readline)。 */
  registerInk(ui: InkUi): void;
  /** Ink 态静默子代理直接输出(否则 write 到 stdout 会冲掉 Ink 渲染)。 */
  silenceSubagents(): void;
  /** 退出收尾:关调度器、取消后台任务;keepProcesses 为真时断开而非杀掉后台进程。 */
  dispose(keepProcesses: boolean): void;
}

export async function buildRuntime(opts: CliOptions, cred: ResolvedCredential, boot: BootContext): Promise<Runtime> {
  const { noWeb, noMcp, noMemory, noSkills, noBuiltinSkills, noHooks, noProjectInstructions, verbose } = opts;
  const { workspaceRoot, trustProject, lines } = boot;
  const write = (s: string) => process.stdout.write(s);
  const ask = (q: string) => lines.ask(q);
  // cfg 形态保持 { apiKey, baseUrl, model } 不变(下游 20+ 处沿用);活引用,账号切换就地改写。
  const cfg = { apiKey: cred.key, baseUrl: cred.baseUrl, model: opts.model || cred.model, provider: cred.provider };
  // L2.1:上下文窗口按模型默认值初始化,可被 env 覆盖。真正的安全网是反应式压缩(loop.ts compact 钩子)。
  // /context-window 运行时修改;手动覆盖后锁死,不随 /model 切换改变。
  const state: RuntimeState = {
    store: undefined as unknown as SessionStore, // 运行路径建好会话存储后由 bindStore 赋值
    sessionTitle: undefined,
    taskTitle: undefined,
    exitSessionId: undefined,
    // YOLO(免审批,只剩硬黑名单要确认):--yolo / DAO_AUTO_APPROVE / settings.defaultMode=bypassPermissions / /yolo。
    yolo: opts.yolo || !!process.env.DAO_AUTO_APPROVE,
    // 长任务自主模式(--goal / 运行时 /goal [目标]):自主连续推进 + 自动批准 + 更高轮数上限。
    longTask: opts.longTask,
    contextWindow: Number(process.env.DAO_CONTEXT_WINDOW) || contextWindowFor(cfg.model),
    contextWindowManuallySet: Number.isFinite(Number(process.env.DAO_CONTEXT_WINDOW)),
    keepBackgroundOnExit: false,
    keySource: cred.source,
    profilesCfg: boot.profilesCfg,
    get activeProfile() { return this.profilesCfg.activeProfile; },
    get profileNames() { return Object.keys(this.profilesCfg.profiles); },
  };

  // models.dev:套餐清单 + 全局模型属性。内置发版快照兜底,磁盘缓存 ~/.dao/cache,过期才重新下载。
  const modelsDev = createModelsDevSource({ cacheFile: path.join(os.homedir(), ".dao", "cache", "models-dev.json"), seed: MODELS_DEV_SEED });
  // 模型属性变了(载入新索引/新目录)后,当前模型的窗口随之校正;手动覆盖时不动。
  const syncContextWindow = () => {
    if (state.contextWindowManuallySet) return;
    state.contextWindow = contextWindowFor(session.model);
    process.env.DAO_CONTEXT_WINDOW = String(state.contextWindow);
  };
  const accounts = createAccountOps({
    ...boot.storage,
    state,
    cfg,
    currentModel: () => session.model,
    applyModel: (model) => { cfg.model = model; session.setModel(model); syncContextWindow(); },
    onModelsLearned: syncContextWindow,
    modelsDev: () => modelsDev.get(),
  });

  const registry = new ToolRegistry();
  for (const tool of [
    readFileTool, writeFileTool, editFileTool,
    execShellTool, jobOutputTool, jobStopTool,
    grepFilesTool, fileSearchTool, askUserTool,
    // --no-web 跳过:不注册就是全流程(含子代理,子代理复用同一个 registry)都拿不到这两个工具。
    ...(noWeb ? [] : [fetchUrlTool, webSearchTool]),
    todoWriteTool, skillTool, agentTool, scheduleTool,
  ]) {
    registry.register(tool);
  }

  // MCP:连配置的 server,把其工具/资源/提示注册进来(名字 mcp__server__*)。失败的 server 不影响其余/启动。
  // --mcp-config 排最后(同名以它为准;/mcp add 仍写第一个文件)。显式给的文件缺失就报错,免得悄悄没挂上。
  for (const f of opts.mcpConfigFiles) if (!existsSync(f)) throw new Error(`--mcp-config 文件不存在:${f}`);
  const mcpConfigFiles = noMcp ? [] : [
    path.join(os.homedir(), ".dao", "mcp.json"),
    path.join(workspaceRoot, ".dao", "mcp.json"),
    ...opts.mcpConfigFiles,
  ];
  const mcpConfig = noMcp ? { mcpServers: {} } : await loadMcpConfig(mcpConfigFiles);
  // elicitation 处理器:连接发生在 UI 就绪前,故经可变引用延迟绑定(下方赋值)。未绑定则婉拒。
  let mcpElicit: ElicitHandler | null = null;
  const mcp = new McpManager(registry, mcpConfig, {
    onElicit: (m, s) => (mcpElicit ? mcpElicit(m, s) : Promise.resolve({ action: "decline" as const })),
    disabledFile: path.join(os.homedir(), ".dao", "mcp_state.json"),
  });
  await mcp.init();
  // MCP server 变化时只入队,由 runTurn 在工具轮边界统一消费——异步直接 push 会拆开未闭合的 tool_use/tool_result。
  const mcpChangeQueue: string[] = [];
  mcp.onServerChange = (notice) => mcpChangeQueue.push(notice);
  // MCP 工具超出自动激活名额后默认隐藏(见 registry.isMcpVisible),靠 ToolSearch 找;没配 MCP 就不注册它。
  if (shouldRegisterToolSearch(mcpConfig)) registry.register(toolSearchTool);

  // LSP:纯协议客户端;server 命令完全来自用户配置。没配置任何 server 就不注册 lsp 工具。
  const lspConfig = await loadLspConfig([
    path.join(os.homedir(), ".dao", "lsp.json"),
    path.join(workspaceRoot, ".dao", "lsp.json"),
  ]);
  const lspManager = new LspManager(lspConfig, pathToFileURL(workspaceRoot).href);
  if (Object.keys(lspConfig.servers ?? {}).length > 0) registry.register(lspTool);

  const lang = getLang();
  // 系统提示里只列工具名:完整描述和参数已经在每轮的 tools 数组里。
  const toolSummaries = registry.toApiTools(undefined, lang).map((x) => x.function.name).join(", ");

  // 文件记忆:~/.dao/projects/<git根slug>/memory/。只在构建系统提示时读一次索引(会话内字节稳定)。
  const memoryDir = memoryDirFor(workspaceRoot);
  if (!noMemory) ensureMemoryDir(memoryDir);
  const memoryIndex = noMemory ? { text: "", truncated: false } : loadMemoryIndex(memoryDir);

  // 插件除 skills 外还可带 commands/agents/hooks;先加载插件、聚合其组件目录。
  const installedPlugins = await loadPlugins();
  const pluginComp = pluginComponentDirs(installedPlugins);
  // 自定义子代理类型(.dao/agents/*.md + 插件 agents/);--no-skills 跳过。内置子代理不受影响。
  const diskAgentDefs = noSkills ? [] : await loadAgentDefs(
    path.join(workspaceRoot, ".dao", "agents"),
    path.join(os.homedir(), ".dao", "agents"),
    pluginComp.agentDirs,
  );
  // 并入内置子代理(explore/verify);同名磁盘定义优先(可覆盖)。
  const diskAgentNames = new Set(diskAgentDefs.map((d) => d.agentType));
  const agentDefs: AgentDef[] = [...diskAgentDefs, ...BUNDLED_AGENTS.filter((a) => !diskAgentNames.has(a.agentType))];
  // 自定义 slash 命令(.dao/commands/*.md + 插件 commands/):/name 展开成 prompt。--no-skills 跳过。
  const customCommands = noSkills ? new Map<string, CustomCommand>() : await loadCustomCommands(
    path.join(workspaceRoot, ".dao", "commands"),
    path.join(os.homedir(), ".dao", "commands"),
    pluginComp.commandDirs,
  );
  const agentTypesHeader = lang === "en"
    ? "\n\n# Available Subagent Types (specify agent_type when dispatching; each has a dedicated role and tools)\n"
    : "\n\n# 可用子代理类型(派 agent 时用 agent_type 指定,各有专属角色与工具)\n";
  const agentTypesSection = agentDefs.length > 0 ? agentTypesHeader + agentDefs.map((d) => formatAgentLine(d)).join("\n") : "";
  // 开箱即用 skill(.dao/skills/ + 已装插件的 skills/):启动只列 name+description,模型用 skill 工具按需取正文。
  // 插件技能打命名空间(=插件名);每条用户消息前重扫一遍,会话中途新增/删除的技能无需重启即生效。
  const scanDiskSkills = async (): Promise<Skill[]> => noSkills ? [] : [
    ...(await loadSkills(path.join(os.homedir(), ".dao", "skills"), path.join(workspaceRoot, ".dao", "skills"))),
    ...(await Promise.all(installedPlugins.map(async (p) => (await loadSkills(p.skillsDir)).map((s) => ({ ...s, namespace: p.name }))))).flat(),
  ];
  const diskSkills = await scanDiskSkills();
  const pluginsDir = pluginsRoot();
  const skillSwitches = createSkillSwitches({
    bundled: noBuiltinSkills ? [] : BUNDLED_SKILLS,
    disk: diskSkills,
    disabledPath: path.join(os.homedir(), ".dao", "skills-disabled.json"),
    sourceOf: (s) => (s.dir.startsWith(pluginsDir) ? "插件" : s.dir.startsWith(workspaceRoot) ? "项目" : "用户"),
  });
  // 本会话可用技能(启动时定;开关变化与每轮重扫后由 applySkillChanges 就地同步)。
  const skills = skillSwitches.active();
  // 开关即时生效:把 skills(ctx.skills 同引用)同步到开关状态,增删各追加一条尾部 system 消息告诉模型
  // (系统提示里的常驻目录不动,保住缓存前缀)。
  const applySkillChanges = (): void => {
    const { added, removed } = syncSkills(skills, skillSwitches.active());
    const gone = removed.filter((r) => !added.some((a) => a.name === r.name)).map((r) => r.name);
    const catalog = skillCatalogLines(added);
    if (catalog) session.messages.push({ role: "system", content: lang === "en" ? `\n# Skills now available (from this point on; load the body with the Skill tool when one matches the task)\n${catalog}` : `\n# 新可用 skill(从现在起生效,匹配任务时先用 Skill 工具加载正文)\n${catalog}` });
    if (gone.length) session.messages.push({ role: "system", content: lang === "en" ? `\n# Skills disabled (do not load these anymore): ${gone.join(", ")}` : `\n# 已停用 skill(不要再加载):${gone.join("、")}` });
  };

  // 真正的交互式会话:有 TTY 且不是一次性调用——决定 ctx.askChoice 是否注入、系统提示词要不要加会话特定指引。
  const interactiveSession = process.stdin.isTTY === true && !opts.prompt;
  const projectInstructionsText = noProjectInstructions ? "" : loadProjectInstructions(workspaceRoot);
  const systemPrompt =
    buildSystemPrompt({
      modelId: cfg.model,
      toolSummaries,
      memoryDir: noMemory ? undefined : memoryDir,
      memoryIndex: memoryIndex.text,
      memoryIndexTruncated: memoryIndex.truncated,
      cwd: workspaceRoot,
      platform: process.platform,
      git: readGitHead(workspaceRoot), // 启动时同步读一次,整会话固定(前缀字节稳定)
      projectInstructions: projectInstructionsText,
      lang,
      interactive: interactiveSession,
    }) + agentTypesSection + skillsSection(skills, lang === "en" ? "en" : "zh")
    + (opts.appendSystemPromptFile ? `\n\n${readFileSync(opts.appendSystemPromptFile, "utf8").trim()}` : "");

  // Ink 交互态注册的审批/提问模态(App 挂载后填入);未填则回退 readline。
  let ink: InkUi | null = null;
  const askUser = (q: string) => (ink ? ink.askUser(q) : ask(`\n${q}\n> `));

  // MCP elicitation → ask 层(运行时 server 中途要结构化输入):无字段=确认;有字段=逐项收字符串,留空即取消。
  mcpElicit = async (message, requestedSchema) => {
    const propsObj = requestedSchema?.properties;
    const props = propsObj && typeof propsObj === "object" ? Object.keys(propsObj as Record<string, unknown>) : [];
    if (props.length === 0) {
      const a = (await askUser(`MCP server 请求确认:${message}(y 接受 / 其它拒绝)`)).trim().toLowerCase();
      return a === "y" || a === "yes" ? { action: "accept", content: {} } : { action: "decline" };
    }
    const content: Record<string, unknown> = {};
    for (const k of props) {
      const v = (await askUser(`MCP 输入「${k}」(${message})— 留空取消:`)).trim();
      if (!v) return { action: "cancel" };
      content[k] = v;
    }
    return { action: "accept", content };
  };

  const readlinePrompt = makeApprovalPrompt(ask, interactiveSession);

  void maybeCleanup(workspaceRoot); // 卫生清理:每日一次、非阻塞、best-effort
  void maybeCheckUpdate((msg) => process.stderr.write(`ℹ ${msg}\n`)); // 更新检查:每日一次、非阻塞、仅提示
  // ---- 权限:分层加载 settings.json,优先级(低→高):user < project < local < CLI < enterprise ----
  // 仅在信任时加载 project/local;否则只用用户级,杜绝未信任目录的规则/默认模式生效。
  const localSettingsFile = path.join(workspaceRoot, ".dao", "settings.local.json");
  const lowerLoaded = await loadPermissions([
    path.join(os.homedir(), ".dao", "settings.json"),
    ...(trustProject ? [path.join(workspaceRoot, ".dao", "settings.json"), localSettingsFile] : []),
  ]);
  const enterpriseLoaded = await loadPermissions([enterpriseSettingsPath()]);
  const ruleSources = new Map<string, string>([...lowerLoaded.sources, ...enterpriseLoaded.sources]);
  const loadedPerms = mergePermissions([lowerLoaded.config, opts.perms, enterpriseLoaded.config]);
  for (const l of [...lowerLoaded.legacy, ...enterpriseLoaded.legacy]) {
    process.stderr.write(`ℹ ${l.file} 里的 permissions.${l.keys.join("/")} 已废弃、不再生效(灾难命令与凭据保护已内置;自定义拦截请用 PreToolUse hook)。\n`);
  }
  // 权限模式只有 default / bypassPermissions(yolo)。
  const getMode = (): PermissionMode => (state.yolo ? "bypassPermissions" : "default");
  const gate = new PermissionGate({
    getMode,
    getRules: () => loadedPerms,
    prompt: (reqs) => (ink?.approvalPrompt ?? readlinePrompt)(reqs), // Ink 态用模态,否则 readline
    getWorkspaceRoot: () => workspaceRoot,
    getMemoryDir: () => (noMemory ? undefined : memoryDir), // 记忆目录在边界内,编辑免审批
    persistRule: (rule) => { appendPermissionSync(localSettingsFile, "allow", rule); ruleSources.set(`allow:${rule}`, localSettingsFile); },
    persistDir: (dir) => { appendPermissionSync(localSettingsFile, "additionalDirectories", dir); ruleSources.set(`additionalDirectories:${dir}`, localSettingsFile); },
  });

  const session = new Session(systemPrompt, cfg.model);
  // 审计 sink:会话 store 就绪(bindStore)后赋值;此前是 no-op,闭包按引用捕获,运行时已是真 sink。
  let cacheSink: CacheAuditSink = { record() {} };
  let skillSink: SkillAuditSink = { loaded() {} };
  let skillRound = 0; // 每条用户消息一轮(关联 loaded)
  // 前缀缓存埋点:命中率骤降(多半是压缩/注入改写了前缀)时,--verbose 下打到 stderr。
  if (verbose) {
    session.onCacheBust(({ from, to, promptTokens, changed }) =>
      console.error(`[cache] 前缀缓存命中率骤降 ${(from * 100).toFixed(0)}%→${(to * 100).toFixed(0)}%(本回合输入 ${promptTokens} tok)${changed.length ? `——变化维度:${changed.join("/")}` : "(前缀维度未变,可能 5min TTL 过期/服务端)"}`),
    );
  }
  // settings/CLI/企业策略指定 bypassPermissions → 等价 YOLO。
  if (loadedPerms.defaultMode === "bypassPermissions") state.yolo = true;
  const sideModels = { cfg, session, audit: (record: Parameters<CacheAuditSink["record"]>[0]) => cacheSink.record(record) };

  // askChoice 只在真正交互式会话里提供:headless 下读 stdin 得空串,会被 loop.ts 的异常恢复误判成
  // "用户选择中止本轮";不给这个函数,AskUserQuestion 退回 ctx.ask(),loop.ts 也据此走 headless 自动恢复。
  const ctx: ToolContext = {
    workspaceRoot,
    headless: !!opts.prompt,
    foregroundRegistry: createForegroundRegistry(),
    readFiles: new Set<string>(),
    readMeta: new Map<string, { mtime: number; size: number }>(),
    ask: askUser,
    ...(interactiveSession ? {
      askChoice: async (q: string, choices: string[], multi?: boolean, meta?: ChoiceMeta) => {
        if (ink) return ink.askChoice(q, choices, multi, meta);
        const hint = multi ? "(回逗号分隔的多个序号,或直接作答)" : "(回序号选择,或直接作答)";
        const line = (o: string, i: number) => `  ${i + 1}. ${o}${meta?.details?.[i] ? ` — ${meta.details[i]}` : ""}`;
        const raw = (await askUser(`${q}\n${choices.map(line).join("\n")}\n${hint}`)).trim();
        const pick = (s: string) => { const n = Number(s.trim()); return Number.isInteger(n) && n >= 1 && n <= choices.length ? choices[n - 1]! : null; };
        if (multi && /[,，]/.test(raw)) {
          const picked = raw.split(/[,，]/).map(pick).filter((x): x is string => x !== null);
          return picked.length ? picked.join(", ") : raw;
        }
        return pick(raw) ?? raw;
      },
    } : {}),
    fetchImpl: fetch,
    extractFromPage: createExtractor(sideModels),
    searchTools: (q: string) => registry.searchAndActivateMcp(q),
    lsp: lspManager,
  };

  // 子代理的直接输出在 Ink 态需静默(否则 write 到 stdout 会冲掉 Ink 渲染;其最终结果仍作工具结果展示)。
  let subagentWrite: (s: string) => void = write;
  ctx.agentDefinitions = agentDefs;
  ctx.skills = skills;
  ctx.recordSkillUse = (name: string) => { skillSink.loaded(skillRound, name); };
  const apiTools = registry.toApiTools(undefined, lang);

  // 生命周期钩子(.dao/hooks.json + 用户级 + 插件):工具前/后、用户提交、会话起止。只有 --no-hooks 才跳过。
  const hooks = noHooks ? [] : loadHooks([
    { path: path.join(os.homedir(), ".dao", "hooks.json") },
    ...pluginComp.hookFiles.map((h) => ({ path: h.file, pluginRoot: h.root })),
    // 未信任目录:不加载项目 hooks(hooks 会在事件时执行命令,是最危险的自动执行面)。
    ...(trustProject ? [{ path: path.join(workspaceRoot, ".dao", "hooks.json") }] : []),
  ]);
  ctx.preToolHook = hooks.length ? async (toolName, argsJson) => {
    const o = await runHooks(hooks, "PreToolUse", { cwd: workspaceRoot, toolName, argsJson, payload: { tool: toolName, args: argsJson } });
    return { block: o.block, reason: o.reason, additionalContext: o.additionalContext, permissionDecision: o.permissionDecision, updatedInput: o.updatedInput };
  } : undefined;
  ctx.postToolHook = async (toolName, argsJson, result) => {
    await runHooks(hooks, "PostToolUse", { cwd: workspaceRoot, toolName, argsJson, payload: { tool: toolName, args: argsJson, result } });
  };
  // SessionStart 注入是每次启动重新生成的合成前缀,会落盘 → resume 重放;用哨兵剔除上次同标记消息,
  // 使其跨多次 --continue 幂等(始终只一条,内容为本次最新)。注入在系统提示之后,首次压缩时被并入摘要。
  const SS_MARK = "[[dao:session-start-hook]]";
  const injectSessionStart = async (): Promise<void> => {
    session.messages = session.messages.filter((m) => !(m.role === "system" && typeof m.content === "string" && m.content.startsWith(SS_MARK)));
    const ss = await runHooks(hooks, "SessionStart", { cwd: workspaceRoot, source: opts.continue ? "resume" : "startup" });
    if (ss.additionalContext.trim()) {
      const sysIdx = session.messages[0]?.role === "system" ? 1 : 0;
      session.messages.splice(sysIdx, 0, { role: "system", content: `${SS_MARK}\n${ss.additionalContext}` });
    }
  };
  const gateUserPrompt = async (text: string): Promise<{ blocked: boolean; reason?: string; additionalContext?: string }> => {
    const up = await runHooks(hooks, "UserPromptSubmit", { cwd: workspaceRoot, payload: { prompt: text } });
    if (up.block) return { blocked: true, reason: up.reason };
    return { blocked: false, additionalContext: up.additionalContext.trim() ? up.additionalContext : undefined };
  };

  // 后台任务管理器:异步子代理 + 通知队列(主循环不阻塞)。Agent/JobOutput/JobStop 共用同一个实例。
  const taskManager = createTaskManager();
  ctx.taskManager = taskManager;
  const backgroundRuntime = new BackgroundRuntime([taskManager, processManager], workspaceRoot);
  // background:调用方已提前打开(先拿会话锁)时传入;否则在这里打开。会话消息只在 state.json。
  const bindStore = async (store: SessionStore, background = new BackgroundStore(store.dir, store.id)) => {
    state.store = store; ctx.backgroundStore = background;
    cacheSink = createCacheAuditSink(store.dir);
    skillSink = createSkillAuditSink(store.dir);
    ctx.toolAudit = createToolAuditSink(store.dir); ctx.permAudit = createPermAuditSink(store.dir, getMode);
    store.bindBackground?.(background, () => backgroundRuntime.checkpoint());
    await recoverBackground(background, backgroundRuntime, taskManager);
    session.messages = repairToolPairs(session.messages);
    const prev = loadState(path.dirname(store.dir), store.id);
    store.saveState({ cwd: workspaceRoot, model: session.model, title: prev?.title, taskTitle: prev?.taskTitle, messages: session.messages, usage: { ...session.usage } });
  };
  // 用户中断(SIGINT/SIGTERM)= 停下:退出前同步落 paused,dao -c 不自动续跑被停掉的轮次。
  const offInterrupt = pauseOnInterrupt(backgroundRuntime);

  // 子代理引擎装配:runAgent 统一入口。
  ctx.runAgent = (params) => runAgent({
    ...params,
    toolUseContext: { ...ctx, sessionModel: session.model },
    availableTools: registry,
    projectInstructions: projectInstructionsText, // 只带项目指令,不继承主代理整份系统提示词
    config: { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey },
    streamChat,
    executeToolCalls,
    gate,
    runTurn,
    write: subagentWrite,
    auditSink: cacheSink,
  });

  // 启动时后台载入模型属性:先 models.dev 全局索引(磁盘缓存,过期才下载),再当前账户目录。失败不影响启动。
  void modelsDev.get().then((snap) => {
    if (snap) { rememberKnownModels(snap.models); syncContextWindow(); }
    if (cfg.apiKey) return accounts.listAccountModels();
  }).catch(() => {});
  // 当前上下文 token:主模型上次真实 prompt_tokens;无真实值时为 0(系统提示是常驻开销,不算已用)。
  const contextTokens = () => session.lastPromptTokens ?? 0;
  // 编辑后诊断命令:显式 DAO_DIAGNOSTICS_CMD 优先;否则 DAO_DIAGNOSTICS=1 时按项目自动探测。默认不跑。
  const DIAG_CMD = process.env.DAO_DIAGNOSTICS_CMD?.trim()
    || (process.env.DAO_DIAGNOSTICS === "1" ? detectDiagnosticsCmd(workspaceRoot) : undefined);
  const makeDiagnose = (signal?: AbortSignal) => (DIAG_CMD ? () => runDiagnosticsCmd(DIAG_CMD, workspaceRoot, signal) : undefined);

  // 压缩:交互/headless/手动 /compact 共用一个入口,策略见 compact.ts createCompactor。
  const compactor = createCompactor({
    summarize: createSummarizer(sideModels),
    tailTokens: () => Math.min(20_000, Math.floor(state.contextWindow / 10)),
    pinned: () => (todoStore.get().length ? formatTodos(todoStore.get()) : undefined),
    isOverflow: isContextLengthError,
  });
  // 上下文估算 = 上次主请求真实 prompt_tokens + 之后追加消息的估算;无真实值时整段估算。
  const contextEstimate = () => session.lastPromptTokens === undefined
    ? estimateTokens(session.messages)
    : session.lastPromptTokens + estimateTokens(session.messages.slice(session.lastSentLength));
  const needsCompact = () => contextEstimate() >= compactThreshold(state.contextWindow, outputLimitFor(session.model, Infinity));
  const compactSession = async (reason: CompactReason): Promise<{ before: number; after: number; note?: string }> => {
    const before = estimateTokens(session.messages);
    const r = await compactor.compact(session.messages, reason);
    session.messages = r.messages;
    if (r.status === "compacted" || r.status === "truncated") {
      // 摘要请求的用量会改写 lastPromptTokens;压缩后从整段估算重新起步。
      session.lastPromptTokens = undefined;
      session.lastSentLength = 0;
    }
    const after = estimateTokens(session.messages);
    const note = {
      compacted: `已压缩对话:~${before.toLocaleString()} → ~${after.toLocaleString()} tok`,
      truncated: `摘要失败(${r.error?.message ?? ""}),已截断更早的对话:~${before.toLocaleString()} → ~${after.toLocaleString()} tok`,
      failed: `压缩失败(${r.error?.message ?? ""}),先继续,下次再试`,
      disabled: undefined,
      skipped: undefined,
    }[r.status];
    return { before, after, ...(note ? { note } : {}) };
  };

  // 防休眠 + 长回合完成通知:回合期间持 wakelock;耗时超阈值则完成时弹桌面通知。
  const NOTIFY_MIN_MS = Number(process.env.DAO_NOTIFY_MIN_MS) || 30000;
  const withPresence = async <T>(fn: () => Promise<T>): Promise<T> => {
    const release = acquireWakeLock();
    const start = Date.now();
    let completed = false;
    try { const result = await fn(); completed = !!result && typeof result === "object" && "kind" in result && result.kind === "completed"; return result; }
    finally {
      release();
      const ms = Date.now() - start;
      if (completed && ms > NOTIFY_MIN_MS) notify("dao", `完成一轮(${Math.round(ms / 1000)}s)`);
    }
  };

  // 主会话的一个用户回合:交互与 headless 共用同一套依赖,只有渲染/边界/落盘不同。
  // 边界处先回灌 MCP 状态变化(只在安全边界写历史),再交给调度器投递排队输入/后台结果。
  const runMainTurn = (o: MainTurnOptions): Promise<TurnOutcome> => {
    const notice = o.events ? (text: string) => o.events!.notice(text) : o.write;
    return withPresence(() => runTurn({
      session,
      config: cfg, // 活引用:账号切换要在同一次 runTurn 期间立刻生效
      registry,
      ctx,
      auditSink: cacheSink,
      auditId: { agent: "main", depth: 0 },
      gate,
      streamChat,
      executeToolCalls,
      write: o.write,
      ...(o.events ? { events: o.events } : {}),
      compact: async (reason) => (await compactSession(reason)).note,
      shouldCompact: needsCompact,
      diagnose: makeDiagnose(o.signal),
      backgroundRuntime,
      listOtherAccounts: () => accounts.list().filter((a) => !a.active).map((a) => ({ name: a.name })), // 限流菜单用
      switchAccountAndWait: accounts.switchTo,
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.onCheckpoint ? { onCheckpoint: o.onCheckpoint } : {}),
      onBoundary: async () => {
        for (const n of mcpChangeQueue.splice(0)) {
          notice(`\n[MCP] ${n}\n`);
          session.messages.push({ role: "system", content: n });
        }
        return o.onBoundary ? await o.onBoundary() : false;
      },
    }));
  };

  return {
    opts, state, session, cfg, ctx, registry, apiTools, gate, getMode, ruleSources, loadedPerms,
    workspaceRoot, sessionsDir: path.join(workspaceRoot, ".dao", "sessions"), systemPrompt, lang,
    taskManager, backgroundRuntime, processManager, mcp, mcpConfigFiles, lspManager, hooks,
    skillSwitches, applySkillChanges, skills, diskSkills, customCommands, installedPlugins, noMemory, memoryDir,
    accounts, contextTokens, bindStore, runMainTurn, compactSession, injectSessionStart, gateUserPrompt,
    skillOps: {
      list: () => skillSwitches.rows(),
      setEnabled: (name, on) => { skillSwitches.set(name, on); applySkillChanges(); },
      batch: (scope, on) => { skillSwitches.batch(scope, on); applySkillChanges(); },
      invocable: () => skills.filter((s) => s.userInvocable !== false).map((s) => ({ slug: callName(s), description: s.description })),
      refresh: async () => {
        try { skillSwitches.replaceDisk(await scanDiskSkills()); applySkillChanges(); } catch { /* 扫描失败保留上次结果 */ }
      },
      nextRound: () => { skillRound++; },
    },
    registerInk: (ui) => { ink = ui; },
    silenceSubagents: () => { subagentWrite = () => {}; },
    dispose: (keepProcesses) => {
      state.scheduler?.close();
      taskManager.cancelAll();
      backgroundRuntime.dispose();
      // 一次性运行已等完所有有限任务,此时还在跑的只有常驻服务:断开不杀,之后可用 dao -c <会话> 按原 id 停止。
      if (state.keepBackgroundOnExit || keepProcesses) processManager.detach(); else processManager.reset();
      state.store?.close?.();
      offInterrupt();
    },
  };
}
