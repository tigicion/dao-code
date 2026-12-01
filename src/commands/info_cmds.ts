// 信息类斜杠命令:上下文/后台任务/MCP/改动/自检/记忆/权限/配置/状态/插件/钩子/子代理/已读文件。
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { estimateTokens } from "../agent/compact.js";
import { jobRows } from "../tools/job_output.js";
import { ensureToolSearch } from "../tools/tool_search.js";
import { removePermissionSync } from "../permissions/settings.js";
import type { SlashCommand, SlashDeps } from "./slash.js";

export function infoCommands(deps: SlashDeps): SlashCommand[] {
  const { session, state } = deps;
  return [
    {
      name: "context", help: "cmd.context",
      run: async (_args, line) => {
        const used = deps.contextTokens();
        const pct = Math.round((used / state.contextWindow) * 100);
        const sys = estimateTokens(session.messages.slice(0, 1));
        // 工具定义 token：用 apiTools（已生成的 JSON schema 描述）粗估
        const toolTok = deps.apiTools.reduce((s, t) => s + Math.ceil((JSON.stringify(t).length) / 3), 0);
        // 技能 frontmatter token（on 的技能描述常驻上下文）
        const onSkills = deps.skillSwitches.rows().filter((r) => r.on);
        const skillTok = onSkills.reduce((n, r) => n + r.tokens, 0);
        // 消息历史细分
        const histMsgs = session.messages.slice(1);
        let assistantTok = 0, userTok = 0, toolCallTok = 0, toolResultTok = 0;
        for (const m of histMsgs) {
          if (m.role === "assistant") {
            if (typeof m.content === "string") assistantTok += Math.ceil(m.content.length / 3);
            if (m.tool_calls) for (const tc of m.tool_calls) toolCallTok += Math.ceil((tc.function.name.length + tc.function.arguments.length) / 3);
          } else if (m.role === "user") {
            if (typeof m.content === "string") userTok += Math.ceil(m.content.length / 3);
            else if (Array.isArray(m.content)) for (const p of m.content) { if (p.type === "text") userTok += Math.ceil(p.text.length / 3); else userTok += 100; }
          } else if (m.role === "tool") {
            const c = m.content as string | unknown[];
            const len = typeof c === "string" ? c.length : JSON.stringify(c).length;
            toolResultTok += Math.ceil(len / 3);
          }
        }
        const histTok = assistantTok + userTok + toolCallTok + toolResultTok;
        // MCP 工具
        const mcpToolCount = deps.registry.countMcpTools();
        const mcpActiveCount = deps.mcp.connectedCount;
        // 自动压缩缓冲区
        const bufferTok = Math.round(state.contextWindow * 0.15);
        const freeTok = Math.max(0, state.contextWindow - used);
        // API 实际用量（本会话累计）
        const u = session.usage;
        const cacheRatio = u.promptTokens > 0 ? ((u.cacheHitTokens / u.promptTokens) * 100).toFixed(1) : "—";
        // 优化建议
        const suggestions: string[] = [];
        if (used > 0 && toolTok > used * 0.15) suggestions.push(`工具定义占 ${Math.round(toolTok / used * 100)}%（/mcp off 关不用的 server 减少工具数）`);
        if (toolResultTok > histTok * 0.5) suggestions.push(`工具结果占对话 ${Math.round(toolResultTok / Math.max(1, histTok) * 100)}%（/compact 压缩历史）`);
        if (skillTok > 5000) suggestions.push(`技能描述占 ~${skillTok.toLocaleString()} tok（/skills off <名> 关不需要的）`);
        if (pct >= 85) suggestions.push("接近上限，下回合将自动压缩（也可 /compact 主动压缩）");
        if (suggestions.length === 0) suggestions.push("余量充足，无需操作");

        const fmt = (n: number) => n.toLocaleString();
        const bar = (ratio: number) => {
          const w = 20;
          const filled = Math.round(ratio * w);
          return "█".repeat(filled) + "░".repeat(w - filled);
        };
        const lines = [
          `上下文用量  ${bar(used / state.contextWindow)}  ${fmt(used)} / ${fmt(state.contextWindow)} tok (${pct}%)`,
          `模型: ${session.model}`,
          "",
          "┌─ 分类明细 ──────────────────────────────┐",
          `  系统提示      ${fmt(sys).padStart(8)} tok  ${(sys / state.contextWindow * 100).toFixed(1)}%`,
          `  工具定义      ${fmt(toolTok).padStart(8)} tok  ${(toolTok / state.contextWindow * 100).toFixed(1)}%`,
          mcpToolCount > 0 ? `  MCP 工具      ${mcpToolCount} 个（${mcpActiveCount} server 连接中）` : null,
          `  技能描述      ${fmt(skillTok).padStart(8)} tok  ${onSkills.length} 个启用`,
          `  对话历史      ${fmt(histTok).padStart(8)} tok`,
          `    ├ assistant ${fmt(assistantTok).padStart(8)} tok`,
          `    ├ user      ${fmt(userTok).padStart(8)} tok`,
          `    ├ tool_call ${fmt(toolCallTok).padStart(8)} tok`,
          `    └ tool_result ${fmt(toolResultTok).padStart(6)} tok`,
          `  压缩缓冲区    ${fmt(bufferTok).padStart(8)} tok  (15% 预留)`,
          `  剩余空间      ${fmt(freeTok).padStart(8)} tok`,
          "└──────────────────────────────────────────┘",
          "",
          `API 累计:输入 ${fmt(u.promptTokens)} · 输出 ${fmt(u.completionTokens)} · 缓存命中 ${cacheRatio}%`,
          "",
          ...suggestions.map((s) => `  • ${s}`),
        ].filter((l) => l !== null);
        return { handled: true, output: lines.join("\n") };
      },
    },
    {
      name: "tasks", help: "cmd.tasks",
      run: async (_args, line) => {
        const r = jobRows(deps.taskManager, true);
        if (r.length === 0) return { handled: true, output: "无运行中的后台任务。" };
        return { handled: true, output: `后台任务(${r.length}):\n` + r.map((row) => `  ${row}`).join("\n") };
      },
    },
    {
      name: "mcp", help: "cmd.mcp",
      run: async (_args, line) => {
        const rest = line.trim().split(/\s+/).slice(1);
        const sub = rest[0] ?? "";
        // /mcp reconnect <name>
        if (sub === "reconnect" && rest[1]) {
          deps.mcp.reconnect(rest[1]).then(() => {}).catch(() => {});
          return { handled: true, output: `正在重连 MCP server「${rest[1]}」…(完成后会通知)` };
        }
        // /mcp toggle <name> [on|off]:不带 on/off 时真正"翻转"当前状态(查当前是否禁用取反),
        // 不再固定解读成"开启"——之前 rest[2] !== "off" 导致不带参数调用永远等于开启,对一个
        // 已经启用的 server 完全没法用这条命令关掉它,和"toggle"这个名字的直觉相悖。
        if (sub === "toggle" && rest[1]) {
          const explicit = rest[2] === "on" ? true : rest[2] === "off" ? false : undefined;
          const currentlyDisabled = deps.mcp.getServerStatus().find((s) => s.name === rest[1])?.disabled ?? false;
          const on = explicit ?? currentlyDisabled;
          deps.mcp.toggle(rest[1], on).then(() => {}).catch(() => {});
          return { handled: true, output: `正在${on ? "启用" : "禁用"} MCP server「${rest[1]}」…` };
        }
        // /mcp add <name> <command> [args...]
        if (sub === "add" && rest[1] && rest[2]) {
          const serverName = rest[1]!;
          const cmd = rest[2]!;
          const args = rest.slice(3);
          ensureToolSearch(deps.registry);
          deps.mcp.addServer(serverName, { command: cmd, args }, deps.mcpConfigFiles).then(() => {}).catch(() => {});
          return { handled: true, output: `正在添加 MCP server「${serverName}」…` };
        }
        // /mcp(无子命令)-- 列表展示
        const statuses = deps.mcp.getServerStatus();
        if (statuses.length === 0) return { handled: true, output: "未配置 MCP 服务器。在 ~/.dao/mcp.json 或 <项目>/.dao/mcp.json 写 mcpServers 即可。" };
        return { handled: true, output: "MCP 服务器:\n" + statuses.map((s) => `  ${s.disabled ? "⊘" : s.ok ? "✓" : "✗"} ${s.name} · ${s.tools} 工具${s.error ? ` · ${s.error}` : ""}${s.disabled ? " · 已禁用" : ""}`).join("\n") + "\n\n用法: /mcp reconnect <name> | /mcp toggle <name> [on|off] | /mcp add <name> <command> [args...]" };
      },
    },
    {
      name: "diff", help: "cmd.diff",
      run: async (_args, line) => {
        try {
          const status = execSync("git status --short", { cwd: deps.workspaceRoot, encoding: "utf8" }).trim();
          const stat = execSync("git diff --stat", { cwd: deps.workspaceRoot, encoding: "utf8" }).trim();
          if (!status && !stat) return { handled: true, output: "无未提交变更。" };
          return { handled: true, output: (status ? `变更文件:\n${status}\n` : "") + (stat ? `\n${stat}` : "") };
        } catch (e) { return { handled: true, output: `git 失败(可能非 git 仓库):${(e as Error).message}` }; }
      },
    },
    {
      name: "doctor", help: "cmd.doctor",
      run: async (_args, line) => {
        const checks: string[] = [];
        checks.push(deps.cfg.apiKey ? `✓ API key 已配置(来源 ${state.keySource})` : "✗ 缺 API key，请用 /account add 添加账户");
        try { checks.push(`✓ dao 在 PATH:${execSync("command -v dao", { encoding: "utf8" }).trim()}`); }
        catch { checks.push("✗ dao 不在 PATH(把 ~/.local/bin 加进 PATH)"); }
        if (process.platform === "darwin") {
          try { execSync(`codesign -v "${process.execPath}" 2>&1`); checks.push("✓ 二进制签名有效"); }
          catch { checks.push("✗ 二进制签名无效 → 重装:npm run bundle:install"); }
        }
        checks.push(`· 工作区 ${deps.workspaceRoot} · 模型 ${session.model} · ${deps.mcp.getServerStatus().length} 个 MCP 服务器`);
        return { handled: true, output: "dao doctor:\n" + checks.map((c) => "  " + c).join("\n") };
      },
    },
    {
      name: "memory", help: "cmd.memory",
      run: async (_args, line) => {
        if (deps.noMemory) return { handled: true, output: "记忆已关闭(--no-memory / --eval)" };
        let idx = "";
        try { idx = readFileSync(path.join(deps.memoryDir, "MEMORY.md"), "utf8").trim(); } catch { /* 无索引 */ }
        return { handled: true, output: `记忆目录:${deps.memoryDir}\n\n${idx || "(暂无)"}` };
      },
    },
    {
      name: "permissions", help: "cmd.permissions",
      run: async (_args, line) => {
        const parts = line.trim().split(/\s+/);
        const g = deps.gate.sessionGrants();
        if (parts[1] === "remove" && parts[2]) {
          const v = parts.slice(2).join(" ");
          for (const key of ["allow", "additionalDirectories"] as const) {
            const src = deps.ruleSources.get(`${key}:${v}`);
            if (src && removePermissionSync(src, key, v)) {
              const list = deps.loadedPerms[key]; const k = list.indexOf(v); if (k >= 0) list.splice(k, 1);
              for (const sl of [g.rules, g.dirs]) { const m = sl.indexOf(v); if (m >= 0) sl.splice(m, 1); }
              deps.ruleSources.delete(`${key}:${v}`);
              return { handled: true, output: `✓ 已移除:${v}(从 ${src})` };
            }
          }
          return { handled: true, output: `✗ 没在已加载的 settings 文件里找到:${v}` };
        }
        const src = (key: string, v: string) => deps.ruleSources.get(`${key}:${v}`) ?? "本会话";
        const rules = [...new Set([...deps.loadedPerms.allow, ...g.rules])];
        const dirs = [...new Set([...deps.loadedPerms.additionalDirectories, ...g.dirs])];
        return { handled: true, output:
          `权限(模式 ${deps.getMode() === "bypassPermissions" ? "免审批" : "默认"})\n` +
          `边界目录(工作区外也可写):\n${dirs.length ? dirs.map((d) => `  ${d}  (${src("additionalDirectories", d)})`).join("\n") : "  (无)"}\n` +
          `放行规则:\n${rules.length ? rules.map((r) => `  ${r}  (${src("allow", r)})`).join("\n") : "  (无)"}\n` +
          `移除:/permissions remove <目录或规则>` };
      },
    },
    {
      name: "config", aliases: ["Config"], help: "cmd.config",
      run: async (_args, line) => {
        return { handled: true, output: `配置:\n  模型 ${deps.cfg.model} · baseUrl ${deps.cfg.baseUrl} · 权限模式 ${deps.getMode()}\n  账户 profile ${state.activeProfile} · key 来源 ${state.keySource}(/account 管理多 key)\n  设置文件:~/.dao/settings.json(用户)· <项目>/.dao/settings.json · .dao/settings.local.json\n(编辑这些文件改配置;权限规则见 /permissions,MCP 见 ~/.dao/mcp.json)` };
      },
    },
    {
      name: "status", help: "cmd.status",
      run: async (_args, line) => {
        const pct = Math.round((deps.contextTokens() / state.contextWindow) * 100);
        const flags = [state.yolo ? "免审批" : "", state.longTask ? "长任务" : ""].filter(Boolean).join("/") || "—";
        return { handled: true, output: `状态:模型 ${session.model} · 模式 ${deps.getMode()} · 开关 ${flags} · 上下文 ${pct}% · 思考 ${process.env.DAO_REASONING_EFFORT || "max"}\n${session.usageSummary()}` };
      },
    },
    {
      name: "plugin", help: "cmd.plugin",
      run: async (_args, line) => {
        if (deps.installedPlugins.length === 0) return { handled: true, output: "未装插件。装:dao plugin add <git-url|路径>(插件根需 plugin.json + skills/)。" };
        const lines = deps.installedPlugins.map((p) => {
          const n = deps.diskSkills.filter((s) => s.dir.startsWith(p.dir)).length;
          return `  ${p.name} · ${n} 技能 · ${p.description}`;
        });
        return { handled: true, output: `已装插件(${deps.installedPlugins.length}):\n` + lines.join("\n") + "\n(增删:dao plugin add/remove,重启生效)" };
      },
    },
    {
      name: "hooks", help: "cmd.hooks",
      run: async (_args, line) => {
        const lines = deps.hooks.map((h) => `  ${h.event}${h.matcher ? `[${h.matcher}]` : ""}: ${h.type === "command" ? h.command : h.type}`);
        if (lines.length === 0) return { handled: true, output: "未配置 hooks。在 ~/.dao/hooks.json 或 <项目>/.dao/hooks.json 配(事件:PreToolUse/PostToolUse/UserPromptSubmit/SessionStart/SessionEnd)。" };
        return { handled: true, output: `已配置 hooks:\n${lines.join("\n")}` };
      },
    },
    {
      name: "agents", help: "cmd.agents",
      run: async (_args, line) => {
        const types = (deps.ctx.agentDefinitions ?? []).filter((d) => d.source !== "built-in");
        if (types.length === 0) return { handled: true, output: "无自定义子代理类型(默认通用子代理可用)。在 .dao/agents/ 定义后用 agent 工具的 agent_type 调。" };
        return { handled: true, output: `可用子代理类型(${types.length}):\n` + types.map((t) => `  ${t.agentType} — ${t.whenToUse}`).join("\n") };
      },
    },
    {
      name: "files", help: "cmd.files",
      run: async (_args, line) => {
        const files = [...(deps.ctx.readFiles ?? [])].map((f) => path.relative(deps.workspaceRoot, f) || f);
        if (files.length === 0) return { handled: true, output: "本会话尚未读取任何文件。" };
        return { handled: true, output: `上下文中读过的文件(${files.length}):\n` + files.slice(0, 50).map((f) => "  " + f).join("\n") + (files.length > 50 ? `\n  …等共 ${files.length} 个` : "") };
      },
    },
  ];
}
