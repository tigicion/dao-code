#!/usr/bin/env node
// 组合根:解析参数 → 子命令 → 凭证/信任 → buildRuntime → runHeadless 或 runInteractive。
import path from "node:path";
import os from "node:os";
import { runShellRunner } from "./tools/shell_runner.js";
import { loadProfiles } from "./config/profiles_store.js";
import { DEFAULTS, type Provider, type ResolvedCredential } from "./config/profiles.js";
import { prepareAccount, fetchModelIds } from "./config/model_catalog.js";
import { resolveCredential } from "./config/credential.js";
import { probeModel } from "./config/validate_key.js";
import { runtimeKeychain, noopKeychain, keychainAvailable } from "./config/keychain.js";
import { migrateLegacyDir } from "./config/migrate_dirs.js";
import { shouldTrustProject, addTrusted } from "./config/trust.js";
import { resolveLang, setLang, getLang, t, readUserLang, writeUserLang } from "./i18n/i18n.js";
import { parseCliArgs, UnknownFlagError, type CliOptions } from "./cli/args.js";
import { runSubcommand } from "./cli/subcommands.js";
import { helpText } from "./cli/help.js";
import { storeAccount, type AccountStorage } from "./cli/accounts.js";
import { createLineReader } from "./cli/line_reader.js";
import { buildRuntime } from "./cli/runtime.js";
import { readStdinPrompt, runHeadless } from "./cli/headless.js";
import { runInteractive } from "./cli/interactive.js";
import { handleInterrupt } from "./cli/interrupt.js";
import { processManager } from "./tools/process_manager.js";
import { readGitHead } from "./git_head.js";
import { detectCapabilities } from "./tui/capabilities.js";
import { resolveBackground } from "./tui/background.js";
import { randomMaxim } from "./tui/maxim.js";
import { runOnboarding } from "./tui/onboarding/run.js";
import { VERSION } from "./version.js";

async function main() {
  // 退出/中断时清理所有后台进程,避免孤儿(长任务里模型常起 dev server/watch)。
  // 但一次性 headless 调用正常跑完退出时不清——这类调用常靠 background:true 起一个要求"保持运行"的服务,
  // 退出就杀等于把这个用法废掉;isHeadlessOneShot 在提示词确定后回填,处理函数注册要趁早(早期崩溃也能兜底)。
  // SIGINT/SIGTERM 是显式中断信号,不管什么模式都应该清——用户/上层主动喊停就是要停干净。
  let cleaned = false;
  let isHeadlessOneShot = false;
  const cleanup = () => {
    if (!cleaned) {
      cleaned = true;
      if (!isHeadlessOneShot) { try { processManager.reset(); } catch {} }
    }
  };
  const cleanupForce = () => { if (!cleaned) { cleaned = true; } try { processManager.reset(); } catch {} };
  process.on("exit", cleanup);
  // 先跑登记的中断钩子(后台状态落成 paused),再杀后台进程、退出。
  process.on("SIGINT", () => handleInterrupt(130, (code) => { cleanupForce(); process.exit(code); }));
  process.on("SIGTERM", () => handleInterrupt(143, (code) => { cleanupForce(); process.exit(code); }));

  const rawArgs = process.argv.slice(2);
  if (await runSubcommand(rawArgs)) return;
  let opts: CliOptions;
  try {
    opts = parseCliArgs(rawArgs);
  } catch (e) {
    if (!(e instanceof UnknownFlagError)) throw e;
    process.stderr.write(`未知参数:${e.flag}(运行 dao --help 查看可用参数)\n`);
    process.exit(2);
  }
  // 语言先于 stdin 提示与迁移提示解析:readUserLang 读 ~/.dao/settings.json(缺失→undefined,容错)。
  setLang(resolveLang(process.env, await readUserLang()));
  // 非终端且没给提示词(管道/重定向):读完 stdin 作为一次性提示词走 headless;空输入给用法提示。
  if (!opts.prompt && !(process.stdin.isTTY && process.stdout.isTTY)) {
    opts.prompt = await readStdinPrompt(process.stdin);
    if (!opts.prompt) {
      process.stderr.write(helpText(getLang(), VERSION));
      process.exit(1);
    }
  }
  isHeadlessOneShot = !!opts.prompt; // 回填给上面注册好的 exit cleanup 用
  const workspaceRoot = process.cwd();
  // codeds → DAO CODE 改名:一次性把旧 .codeds/ 数据(项目级+用户级)整体迁到 .dao/。
  // 必须在任何 .dao 路径被读写之前做;失败不阻塞启动(等价于全新环境)。
  for (const base of [workspaceRoot, os.homedir()]) {
    const r = await migrateLegacyDir(path.join(base, ".codeds"), path.join(base, ".dao")).catch(() => "absent" as const);
    if (r === "migrated") process.stdout.write(`${t("ui.migrated", path.join(base, ".codeds"), path.join(base, ".dao"))}\n`);
  }
  const write = (s: string) => process.stdout.write(s);
  const lines = createLineReader();

  // 背景(亮/暗)检测:env 显式 > OSC 11 向终端查背景色 > 默认 dark。在 readline 与 Ink 之前做,stdin 干净。
  const bg = await resolveBackground(process.env);

  // ---- 解析当前生效凭证:CLI --api-key(如有) > 激活 profile(钥匙串/文件)> 首次运行引导 ----
  const storage: AccountStorage = {
    keyFile: path.join(os.homedir(), ".dao", "config.json"),
    kc: keychainAvailable() ? runtimeKeychain : noopKeychain, // keychain 优先,文件兜底
  };
  const accountsHost = { profilesCfg: await loadProfiles(storage.keyFile) }; // 自动迁移旧版 { apiKey }
  let resolved: ResolvedCredential | null;
  if (opts.apiKey && opts.provider) {
    // headless 临时 key:构造合成凭证(不持久化)。--model 显式指定则直接用;未给则按账户目录选首选模型。
    const account: { provider: Provider; baseUrl: string; key: string } = { provider: opts.provider, baseUrl: DEFAULTS[opts.provider].baseUrl, key: opts.apiKey };
    const selected = opts.model ? { ok: true as const, model: opts.model } : await prepareAccount(account);
    if (!selected.ok) throw new Error(t(`validate.reason.${selected.reason}`));
    resolved = { ...account, model: selected.model, source: "cli:--api-key" };
  } else {
    resolved = await resolveCredential(accountsHost.profilesCfg, storage.kc);
  }
  let firstRun = false; // 跑过 key 引导 → 信任步骤呈现为同一 onboarding 的下一步

  // welcome 束(纯数据):banner 信息 + 能力 + 背景 + 箴言。Ink onboarding 与 runInkApp 共用同一束。
  const welcomeInfo = {
    model: opts.model || resolved?.model || "", // 首启尚无凭证时为空,引导完成后回填
    thinking: process.env.DAO_REASONING_EFFORT || "max",
    cwd: workspaceRoot,
    version: VERSION,
    branch: readGitHead(workspaceRoot).branch,
  };
  const welcome = { info: welcomeInfo, caps: detectCapabilities(process.env, process.stdout.isTTY ?? false, process.stdout.columns), bg, maxim: randomMaxim() };

  // 目录信任在首启分支之前先求值,便于 onboarding 结果覆盖(onboarding 内已处理信任问答)。
  let trustProject = await shouldTrustProject(workspaceRoot);

  if (!resolved) {
    if (process.stdin.isTTY && !opts.prompt) {
      // 真终端:Ink 引导。交互路径全程不创建 readline(create+close 会污染 stdin → Ink 挂载即退出)。
      const ob = await runOnboarding({
        welcome,
        detectedLang: getLang(),
        prepareAccount,
        fetchModels: (c) => fetchModelIds(c),
        validate: (c) => probeModel(c),
        persist: async (provider, meta, key) => ({ resolved: await storeAccount(accountsHost, storage, key, provider, meta.baseUrl, meta.model) }),
        writeLang: (lang) => writeUserLang(lang),
        trustCurrent: () => addTrusted(workspaceRoot),
        workspaceRoot,
      });
      if (!ob) { write(`${t("onboard.abortNoKey")}\n`); process.exit(1); }
      resolved = ob.resolved;
      welcomeInfo.model = opts.model || resolved.model;
      trustProject = ob.trusted; // onboarding 内已处理信任,跳过后续 readline 信任问答
      if (!ob.trusted) write(`${t("trust.untrusted")}\n`);
      firstRun = true;
    } else {
      // 非交互(管道/CI):无法引导。提示用 --api-key CLI 参数或先跑交互模式配 profile。
      console.error([t("key.missing.title"), t("key.missing.cli"), t("key.missing.tty"), t("key.help")].join("\n"));
      lines.close();
      process.exit(1);
    }
  }

  // ---- 目录信任:紧接 key 之后,作为首次 onboarding 的第二步 ----
  // 未信任目录【不加载】其项目级 settings/hooks,防恶意仓库自动执行。交互终端直接问,y→信任并当场加载;
  // headless 与非 TTY 不弹问,默认不信任。首启时 onboarding 已问过信任,这里不再重复问。
  if (!trustProject) {
    if (process.stdin.isTTY && !opts.prompt && !firstRun) {
      const a = (await lines.ask(`\n${t("trust.prompt", workspaceRoot)}`)).trim().toLowerCase();
      if (a === "y" || a === "yes") {
        await addTrusted(workspaceRoot);
        trustProject = true;
        write(`${t("trust.trusted")}\n`);
      } else {
        write(`${t("trust.untrusted")}\n`);
      }
    } else if (!process.stdin.isTTY || opts.prompt) {
      process.stderr.write(`${t("trust.nonTty")}\n`);
    }
  }
  if (firstRun) write(`\n${t("onboard.done")}\n`);

  const rt = await buildRuntime(opts, resolved, { workspaceRoot, profilesCfg: accountsHost.profilesCfg, storage, trustProject, lines });
  try {
    if (opts.prompt) {
      // 一次性调用(含 eval)不弹交互;会话存储与审计 trace 与交互态同一套。
      await runHeadless(rt, opts.prompt);
    } else {
      // Ink 交互态:常见路径下从未创建 readline(stdin 干净);仅信任问答用过 rl,此时关掉让出 stdin。
      lines.close();
      await runInteractive(rt, { welcome, firstRun });
    }
  } finally {
    rt.dispose(isHeadlessOneShot);
    lines.close();
  }
}

// 收尾后显式退出:HTTP keep-alive socket 等滞留 handle 会让 Node 排不空事件循环、不自然退出。
// 要紧的 await(mcp.close 等)都已在 main 内完成。
(process.argv[2] === "--dao-shell-runner" && process.argv[3] ? runShellRunner(process.argv[3]) : main()).then(
  () => { process.exit(0); },
  (err) => {
    console.error("\n" + (err as Error).message);
    process.exit(1);
  },
);
