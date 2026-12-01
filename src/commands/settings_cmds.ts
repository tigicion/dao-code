// 设置类斜杠命令:技能开关/思考强度/上下文窗口/账户/模型/权限模式/长任务;另含仅交互界面可用的 /theme /loop /lang。
import { DEFAULTS, type Provider } from "../config/profiles.js";
import { LONG_TASK_DIRECTIVE, LONG_TASK_DIRECTIVE_EN } from "../prompt/system_prompt.js";
import { switchLang, getLang, t, type Lang } from "../i18n/i18n.js";
import type { SlashCommand, SlashDeps } from "./slash.js";

export function settingsCommands(deps: SlashDeps): SlashCommand[] {
  const { session, state } = deps;
  return [
    { name: "model", help: "cmd.model", pauses: true, run: async (_args, line) => deps.accounts.modelCommand(line) },
    {
      name: "skills", help: "cmd.skills",
      run: async (_args, line) => {
        const [sub, arg] = line.trim().split(/\s+/).slice(1);
        // 批量:/skills <bundled|installed|all> off|on
        if ((sub === "bundled" || sub === "installed" || sub === "all") && (arg === "off" || arg === "on")) {
          const n = deps.skillSwitches.batch(sub, arg === "on");
          deps.applySkillChanges();
          const label = sub === "bundled" ? "内置" : sub === "installed" ? "第三方" : "全部";
          return { handled: true, output: `已${arg === "on" ? "开启" : "关闭"}${label}技能(${n} 个,已生效)` };
        }
        if (sub === "off" || sub === "on") {
          if (!arg || !deps.skillSwitches.isKnown(arg)) return { handled: true, output: `未知技能:${arg ?? "(空)"}。/skills 看列表;批量用 /skills <bundled|installed|all> off|on` };
          deps.skillSwitches.set(arg, sub === "on");
          deps.applySkillChanges();
          return { handled: true, output: `已${sub === "off" ? "禁用" : "启用"}技能 ${arg}(已生效)` };
        }
        return { handled: true, output: deps.skillSwitches.formatList() };
      },
    },
    {
      name: "effort", help: "cmd.effort",
      run: async (_args, line) => {
        const valid = ["low", "medium", "high", "max"];
        const arg = line.trim().split(/\s+/)[1];
        const cur = process.env.DAO_REASONING_EFFORT || "max";
        if (!arg) return { handled: true, output: `当前思考强度:${cur}。用法:/effort <${valid.join("|")}>` };
        if (!valid.includes(arg)) return { handled: true, output: `无效:${arg}(可选 ${valid.join("/")})` };
        process.env.DAO_REASONING_EFFORT = arg;
        return { handled: true, output: `思考强度已设为 ${arg}(下一回合生效)` };
      },
    },
    {
      name: "context-window", help: "cmd.context-window",
      run: async (_args, line) => {
        const arg = line.trim().split(/\s+/)[1];
        const fmtTok = (n: number) => n.toLocaleString();
        if (!arg) {
          return { handled: true, output: `当前上下文窗口:${fmtTok(state.contextWindow)} tok(${(state.contextWindow / 1000).toFixed(0)}K)。\n用法:\n  /context-window 200K  — 200,000 tok\n  /context-window 1M    — 1,000,000 tok\n  /context-window 500   — 自定义,单位 K(即 500,000 tok)` };
        }
        // 解析:200K / 1M / 纯数字(单位 K)
        const m = arg.match(/^(\d+(?:\.\d+)?)\s*([KkMm])?$/);
        if (!m) return { handled: true, output: `无效格式:「${arg}」。用法:/context-window <200K|1M|<数字>K>(纯数字单位为 K)` };
        const num = Number(m[1]);
        const unit = (m[2] ?? "K").toUpperCase();
        const tok = unit === "M" ? num * 1_000_000 : num * 1_000;
        if (tok < 1000) return { handled: true, output: `上下文窗口过小(${tok} tok),最小 1K。` };
        state.contextWindow = tok;
        process.env.DAO_CONTEXT_WINDOW = String(tok);
        state.contextWindowManuallySet = true; // 手动设过后锁死,后续切模型不再自动联动
        return { handled: true, output: `上下文窗口已设为 ${fmtTok(tok)} tok(${(tok / 1000).toFixed(0)}K),自动压缩阈值 ${fmtTok(Math.round(tok * 0.85))} tok(85%)。立即生效。` };
      },
    },
    {
      name: "account", aliases: ["accounts"], help: "cmd.account", pauses: true,
      run: async (_args, line) => {
        const [target, ...restA] = line.trim().split(/\s+/).slice(1);
        if (target === "add") {
          const key = restA[0];
          if (!key) return { handled: true, output: "请在终端输入 /account add，按引导粘贴密钥。" };
          const knownProviders = Object.keys(DEFAULTS) as Provider[];
          const providerArg = restA[1] as Provider | undefined;
          if (providerArg && !knownProviders.includes(providerArg)) {
            return { handled: true, output: `未知 provider:${providerArg}(可选:${knownProviders.join(" / ")})` };
          }
          const nameArg = restA[2];
          const result = await deps.accounts.add(key, nameArg, providerArg ?? "deepseek");
          return { handled: true, output: result.ok ? `已添加并切到账户「${result.name}」。` : `添加失败：${deps.accounts.reasonText(result.reason)}` };
        }
        if (target === "rm" && restA[0]) {
          if (!state.profileNames.includes(restA[0]!)) return { handled: true, output: `无此账户:${restA[0]}` };
          if (!(await deps.accounts.remove(restA[0]))) return { handled: true, output: "删除失败，无法读取替代账户的凭据。" };
          return { handled: true, output: `✓ 已删除账户「${restA[0]}」。当前:${state.keySource || "未配置"}` };
        }
        if (target) {
          if (!state.profileNames.includes(target)) return { handled: true, output: `无此账户:${target}(/account 看列表)` };
          return (await deps.accounts.switchTo(target))
            ? { handled: true, output: `✓ 已切到账户「${target}」,下一回合生效。` }
            : { handled: true, output: `切换失败:${target}` };
        }
        // 无参且无选择器(非 Ink/退化):退回文本列表
        const rows = deps.accounts.list();
        const list = rows.length ? rows.map((r) => `${r.active ? "● " : "  "}${r.name} · ${r.detail}`).join("\n") : "  （尚无账户，可用 /account add 添加）";
        return { handled: true, output: `账户 · 当前来源 ${state.keySource}\n${list}\n(/account add 添加账户 · /account <名> 切换 · /account rm <名> 删除)` };
      },
    },
    {
      name: "bypass", aliases: ["yolo"], help: "cmd.bypass",
      run: async (_args, line) => { // /yolo 保留为别名
        // /yolo 是免审批的快捷开关(可开可关,与 /mode 免审批 等价)。
        if (state.yolo) {
          state.yolo = false;
          return { handled: true, output: "免审批已关闭:恢复默认(工作区内放行,越界/凭据/MCP/灾难命令才问)。" };
        }
        state.yolo = true;
        return { handled: true, output: "免审批已开启(灾难命令仍需确认)。慎用。" };
      },
    },
    {
      name: "mode", help: "cmd.mode",
      run: async (_args, line) => {
        const arg = line.trim().split(/\s+/)[1];
        if (!arg) return { handled: true, output: `当前权限模式:${deps.getMode() === "bypassPermissions" ? "免审批" : "默认"}。Shift+Tab 在 默认 ↔ 免审批 间切换;也可 /mode <default|yolo>。` };
        if (arg === "yolo" || arg === "bypass" || arg === "bypassPermissions" || arg === "免审批") {
          state.yolo = true;
          return { handled: true, output: "免审批已开启(灾难命令仍需确认)。慎用。" };
        }
        if (arg === "default" || arg === "默认") {
          state.yolo = false;
          return { handled: true, output: "权限模式:默认(工作区内放行,越界写入/凭据文件/MCP/灾难命令才问)。" };
        }
        return { handled: true, output: `未知模式:${arg}(可选 default / yolo)` };
      },
    },
    {
      name: "goal", aliases: ["task"], help: "cmd.goal", pauses: true,
      run: async (_args, line) => { // task 为旧别名
        const arg = line.trim().slice(1).split(/\s+/).slice(1).join(" ").trim();
        if (arg) {
          // /goal <目标>:确保长任务模式已开,并立即把目标当作一个回合跑(不丢 prompt)。
          if (!state.longTask) {
            state.longTask = true;
            session.messages.push({ role: "system", content: deps.lang === "en" ? LONG_TASK_DIRECTIVE_EN : LONG_TASK_DIRECTIVE });
          }
          return { handled: true, prompt: arg };
        }
        // 无参数:沿用开关语义。
        state.longTask = !state.longTask;
        if (state.longTask) {
          session.messages.push({ role: "system", content: deps.lang === "en" ? LONG_TASK_DIRECTIVE_EN : LONG_TASK_DIRECTIVE });
          return { handled: true, output: deps.lang === "en" ? "∞ Long-task mode enabled: autonomous continuous advancement + higher turn limit. Use /goal <goal> or describe your long task to begin." : "∞ 长任务自主模式已开启:自主连续推进 + 更高轮数;直接 /goal <目标> 或说出要做的长任务即可。" };
        }
        return { handled: true, output: deps.lang === "en" ? "Long-task mode disabled." : "长任务模式已关闭。" };
      },
    },
    {
      name: "coordinator", help: "cmd.coordinator", pauses: true, hidden: true,
      run: async (_args, line) => {
        // Coordinator 已并入长任务自主模式(阶段化编排现写在 LONG_TASK_DIRECTIVE 里)。保留为别名:开启长任务。
        if (!state.longTask) {
          state.longTask = true;
          session.messages.push({ role: "system", content: deps.lang === "en" ? LONG_TASK_DIRECTIVE_EN : LONG_TASK_DIRECTIVE });
        }
        return { handled: true, output: "❖ Coordinator 已并入长任务自主模式:已开启(自主推进 + 任务大时自动按研究→综合→实现→验证分阶段)。直接说出要做的较大任务即可。" };
      },
    },
    {
      // /lang [zh|en]:无参在 zh/en 间切换;带参校验后切换。立即生效并持久化到 settings.json。
      name: "lang", help: "cmd.lang",
      run: async (arg) => {
        const raw = arg === "zh" || arg === "en" ? arg : (arg ? "" : getLang() === "zh" ? "en" : "zh");
        if (raw !== "zh" && raw !== "en") {
          return { handled: true, output: `✗ 无效语言「${arg}」,可选:zh / en` };
        }
        const next: Lang = raw;
        void switchLang(next);
        return { handled: true, output: next === "zh" ? "已切换语言:中文(已保存,重启后仍生效)" : "Language switched: English (saved, persists after restart)" };
      },
    },
    // 交互界面自行处理(App 拦截);文本路径只提示。
    { name: "theme", help: "cmd.theme", run: async () => ({ handled: true, output: t("slash.tuiOnly", "theme") }) },
    { name: "loop", help: "cmd.loop", run: async () => ({ handled: true, output: t("slash.tuiOnly", "loop") }) },
  ];
}
