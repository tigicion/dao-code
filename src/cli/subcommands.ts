import { resolveLang, readUserLang } from "../i18n/i18n.js";
import { VERSION } from "../version.js";
import { addTrusted } from "../config/trust.js";
import { scheduleAdd, scheduleList, scheduleRemove } from "../schedule.js";
import { loadPlugins, installPlugin, removePlugin } from "../plugins.js";
import { installSkills } from "../skills/install.js";
import { helpText, isHelpRequest } from "./help.js";

// 不连 API 的操作员子命令。已处理返回 true(调用方直接结束);用法错误/失败时自行 exit(1)。
export async function runSubcommand(rawArgs: string[]): Promise<boolean> {
  // --help/--version 必须在任何初始化(读配置/连 API)之前拦下,否则整句会被当 prompt 发给模型。
  if (isHelpRequest(rawArgs)) {
    process.stdout.write(helpText(resolveLang(process.env, await readUserLang()), VERSION));
    return true;
  }
  if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
    process.stdout.write(`dao-code v${VERSION}\n`);
    return true;
  }
  // dao trust —— 信任当前目录,允许加载其项目级 .dao/settings.json 与 hooks.json。
  if (rawArgs[0] === "trust") {
    const cwd = process.cwd();
    await addTrusted(cwd);
    process.stdout.write(`✓ 已信任 ${cwd}(下次启动将加载其 .dao/settings.json 与 hooks.json)\n`);
    return true;
  }
  // dao schedule add|list|remove —— 本地 OS crontab 定时跑 headless dao。
  if (rawArgs[0] === "schedule" || rawArgs[0] === "Schedule") {
    const sub = rawArgs[1];
    const w = (s: string) => process.stdout.write(s);
    try {
      if (sub === "add") {
        const cron = rawArgs[2], prompt = rawArgs.slice(3).join(" ");
        if (!cron || !prompt) { process.stderr.write('用法:dao schedule add "<cron 5 字段>" "<prompt>"\n'); process.exit(1); }
        await scheduleAdd(cron, prompt, process.cwd(), process.execPath, w);
      } else if (sub === "list") {
        await scheduleList(w);
      } else if (sub === "remove") {
        await scheduleRemove(Number(rawArgs[2]), w);
      } else {
        process.stderr.write("用法:dao schedule <add \"<cron>\" \"<prompt>\" | list | remove <n>>\n");
        process.exit(1);
      }
    } catch (e) { process.stderr.write(`schedule 失败:${(e as Error).message}\n`); process.exit(1); }
    return true;
  }
  // dao plugin add|list|remove —— 插件(打包 skills,~/.dao/plugins/<名>/)。
  if (rawArgs[0] === "plugin") {
    const sub = rawArgs[1];
    const w = (s: string) => process.stdout.write(s);
    try {
      if (sub === "add" && rawArgs[2]) await installPlugin(rawArgs[2], w);
      else if (sub === "list") {
        const ps = await loadPlugins();
        w(ps.length ? "已装插件:\n" + ps.map((p) => `  ${p.name} — ${p.description}`).join("\n") + "\n" : "未装任何插件。\n");
      } else if (sub === "remove" && rawArgs[2]) await removePlugin(rawArgs[2], w);
      else { process.stderr.write("用法:dao plugin <add <git-url|路径> | list | remove <名>>\n"); process.exit(1); }
    } catch (e) { process.stderr.write(`plugin 失败:${(e as Error).message}\n`); process.exit(1); }
    return true;
  }
  // dao skill add <git-url|本地路径> [--user|--project]。装完即退。
  if (rawArgs[0] === "skill" && rawArgs[1] === "add") {
    const rest = rawArgs.slice(2);
    const source = rest.find((a) => !a.startsWith("--"));
    const scope: "user" | "project" = rest.includes("--project") ? "project" : "user"; // 默认用户级(技能多为通用)
    if (!source) { process.stderr.write("用法:dao skill add <git-url|本地路径> [--user|--project]\n"); process.exit(1); }
    try {
      await installSkills(source, scope, process.cwd(), (s) => process.stdout.write(s));
      process.stdout.write("(已在运行的 dao 会话从下一条消息起可用,无需重启)\n");
    } catch (e) {
      process.stderr.write(`安装失败:${(e as Error).message}\n`);
      process.exit(1);
    }
    return true;
  }
  return false;
}
