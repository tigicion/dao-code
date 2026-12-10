import { isProvider, type Provider } from "../config/profiles.js";
import { extractCliPermissions, type PermissionsConfig } from "../permissions/settings.js";
import { findUnknownFlag } from "./help.js";

export interface CliOptions {
  /** 非空即 headless 一次性运行。 */
  prompt: string;
  continue: boolean;
  resumeId?: string;
  yolo: boolean;
  verbose: boolean;
  noMemory: boolean;
  noSkills: boolean;
  noBuiltinSkills: boolean;
  noMcp: boolean;
  noProjectInstructions: boolean;
  noWeb: boolean;
  noHooks: boolean;
  apiKey?: string;
  provider?: Provider;
  model?: string;
  perms: PermissionsConfig;
  longTask: boolean;
  mcpConfigFiles: string[];
  appendSystemPromptFile?: string;
}

/** 不认识的 --xxx:调用方打印提示并以退出码 2 结束。 */
export class UnknownFlagError extends Error {
  constructor(readonly flag: string) {
    super(`unknown flag: ${flag}`);
  }
}

// 纯函数:不读环境、不做 I/O。子命令(help/version/trust/...)由 runSubcommand 先行拦下。
export function parseCliArgs(rawArgs: string[]): CliOptions {
  // 不认识的 --xxx 直接报错:否则会被拼进提示词,触发一次真实运行(如拼错的 --hlep)。
  const unknownFlag = findUnknownFlag(rawArgs);
  if (unknownFlag) throw new UnknownFlagError(unknownFlag);
  const has = (f: string) => rawArgs.includes(f);
  // --continue/-c 可选带一个显式会话 id(如 dao -c 20260717-143212-b8wt),直接续写那一个会话文件;
  // 不给就续写"最近一个可续写的会话"(findResumable)。取值规则:紧跟在 --continue/-c 后面、且本身
  // 不是另一个已知 flag 的 token——否则这个 id 会被当成普通文本,连同别的内容一起被误发成一次性
  // 提示词发给模型(真实撞见过:dao -c <id> 里的 id 被当 argvPrompt 直接发出去,触发一次真实 API 调用)。
  const continueFlagIdx = (() => { const i = rawArgs.indexOf("--continue"); return i >= 0 ? i : rawArgs.indexOf("-c"); })();
  const continueArgRaw = continueFlagIdx >= 0 ? rawArgs[continueFlagIdx + 1] : undefined;
  const resumeId = continueArgRaw && !continueArgRaw.startsWith("-") ? continueArgRaw : undefined;
  // --eval:评测模式糖,等价于同时 --no-memory --no-skills --no-mcp --no-project-instructions --no-web。
  // 每个子开关也可单独使用。--no-skills 的隔离范围覆盖"磁盘/插件自定义"通道:
  // 磁盘/插件技能 + 自定义子代理定义(.dao/agents)+ 自定义 slash 命令(.dao/commands)——三者都是同一类
  // 用户/项目/插件自带的、会改变模型行为的注入源,不隔离会让评测结果混入本机个性化配置的影响。
  // DAO 自带的内置技能(BUNDLED_SKILLS)和 hooks 不受 --eval 影响:它们是 DAO 本身能力的一部分,
  // 不是"本机个性化配置",评测时应该像真实使用一样可用;仍可用 --no-skills/--no-hooks 单独关闭。
  // --no-web 关 WebSearch/WebFetch(和 MCP 同属"外部、不受控的信息源"):terminal-bench
  // polyglot-rust-c 真实撞见过模型联网搜到并抓取了该题带 canary GUID 的官方 solve.sh 全文
  // (2026-07-30 真实复测)——这类基准任务的参考答案已被公开镜像到 GitHub,评测时开着网络工具
  // 就是给模型一条查答案的路,而不是在测真实解题能力,污染的是 reward 本身,不是某道具体题的
  // 结果。这两个工具会连公网抓取任意内容,污染风险和 MCP server 是同一类,理应和 MCP 一起归入
  // "评测保持纯净"的默认关闭范围。
  // 项目/用户级自定义指令(DAO.md)同样是"用户自定义、会改变模型行为"的影响源,也归 --eval。
  const evalFlag = has("--eval");
  // headless 临时 key:--api-key <key> + --provider <deepseek|volcengine|qianfan|zhipu|...>
  const apiKeyIdx = rawArgs.indexOf("--api-key");
  const apiKey = apiKeyIdx >= 0 ? rawArgs[apiKeyIdx + 1] : undefined;
  const providerIdx = rawArgs.indexOf("--provider");
  const providerRaw = providerIdx >= 0 ? rawArgs[providerIdx + 1] : undefined;
  const provider = isProvider(providerRaw) ? providerRaw : undefined;
  if (apiKeyIdx >= 0 && (!apiKey || apiKey.startsWith("--") || !provider)) {
    throw new Error("请同时提供 --api-key 和有效的 --provider。");
  }
  const modelIdx = rawArgs.indexOf("--model");
  const model = modelIdx >= 0 ? rawArgs[modelIdx + 1] : undefined;
  // --mcp-config(可重复)/--append-system-prompt-file:只对本次会话生效,与 Claude Code 同名同义。
  const valuesOf = (f: string) => rawArgs.flatMap((a, i) => {
    const v = rawArgs[i + 1];
    return a === f && v !== undefined && !v.startsWith("--") ? [v] : [];
  });
  const mcpConfigFiles = valuesOf("--mcp-config");
  const appendSystemPromptFile = valuesOf("--append-system-prompt-file").at(-1);
  const flags = new Set(["--yolo", "--continue", "-c", "--goal", "--task", "--coordinator", "--verbose", "--debug", "--api-key", "--provider", "--model", "--eval", "--no-memory", "--no-skills", "--no-mcp", "--no-hooks", "--no-project-instructions", "--no-web", "--mcp-config", "--append-system-prompt-file"]);
  // 同时把每个 flag 后面的参数值也加进 flags(避免被拼成 prompt)
  for (const v of [apiKey, providerRaw, resumeId, model, ...mcpConfigFiles, appendSystemPromptFile]) if (v) flags.add(v);
  // 先抽取 CLI 权限规则/模式(--allow/--deny/--add-dir/--permission-mode),其余再去掉布尔 flag 作 prompt。
  const { config: perms, rest } = extractCliPermissions(rawArgs);
  return {
    prompt: rest.filter((a) => !flags.has(a)).join(" ").trim(),
    continue: has("--continue") || has("-c"),
    resumeId,
    yolo: has("--yolo"),
    verbose: has("--verbose") || has("--debug"),
    noMemory: evalFlag || has("--no-memory"),
    // 只管磁盘/插件技能 + 自定义子代理/命令,不管内置技能(见 noBuiltinSkills)。
    noSkills: evalFlag || has("--no-skills"),
    // 内置技能单独一个开关,--eval 不隐含它,只有显式 --no-skills 才关。
    noBuiltinSkills: has("--no-skills"),
    noMcp: evalFlag || has("--no-mcp"),
    noProjectInstructions: evalFlag || has("--no-project-instructions"),
    noWeb: evalFlag || has("--no-web"),
    noHooks: has("--no-hooks"),
    apiKey,
    provider,
    model,
    perms,
    // --task/--coordinator 为旧别名,均进长任务自主模式(已并入)
    longTask: has("--goal") || has("--task") || has("--coordinator"),
    mcpConfigFiles,
    appendSystemPromptFile,
  };
}
