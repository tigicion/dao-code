import type { Tool } from "../tools/types.js";
import type { ApprovalGate, ApprovalPrompt, ApprovalRequest, GateDecision } from "../approval/types.js";
import { decide, rememberKey, type Verdict } from "./engine.js";
import type { PermissionsConfig, PermissionMode } from "./settings.js";

export interface GateOptions {
  getMode: () => PermissionMode;
  getRules: () => PermissionsConfig;
  prompt: ApprovalPrompt;
  getWorkspaceRoot: () => string;
  getMemoryDir?: () => string | undefined;
  /** "始终允许"持久化:一条 allow 规则 / 一个边界目录 */
  persistRule: (rule: string) => void | Promise<void>;
  persistDir: (dir: string) => void | Promise<void>;
}

// 本会话放行状态:父 gate 与子代理 gate 共享(子代理里点的"本会话允许"父级同样生效)。
interface SessionGrants { rules: string[]; dirs: string[] }

export class PermissionGate implements ApprovalGate {
  private grants: SessionGrants;

  constructor(private opts: GateOptions, grants?: SessionGrants) {
    this.grants = grants ?? { rules: [], dirs: [] };
  }

  getMode(): PermissionMode { return this.opts.getMode(); }

  /** 子代理用:指定 mode / 工作区根(worktree),其余(规则、会话放行、审批交互)共享。 */
  withOverride(mode: PermissionMode, workspaceRoot?: string): PermissionGate {
    return new PermissionGate({
      ...this.opts,
      getMode: () => mode,
      ...(workspaceRoot ? { getWorkspaceRoot: () => workspaceRoot } : {}),
    }, this.grants);
  }

  /** 本会话额外放行(含持久化后同步进来的)的规则/目录;供 /permissions 展示。 */
  sessionGrants(): Readonly<SessionGrants> { return this.grants; }

  verdict(toolName: string, argsJson: string): Verdict {
    const rules = this.opts.getRules();
    const root = this.opts.getWorkspaceRoot();
    const mem = this.opts.getMemoryDir?.();
    return decide({
      toolName, argsJson, mode: this.opts.getMode(), workspaceRoot: root,
      allow: [...rules.allow, ...this.grants.rules],
      dirs: [root, ...rules.additionalDirectories, ...(mem ? [mem] : []), ...this.grants.dirs],
    });
  }

  decide(toolName: string, argsJson: string, tool: Tool): GateDecision {
    if (this.verdict(toolName, argsJson).decision === "ask") return "ask";
    // 工具自检只能收紧;yolo 下 ask 升级不拦(用户已自担风险)。
    const tc = tool.checkPermissions?.(argsJson);
    if (tc === "deny") return "deny";
    if (tc === "ask" && this.opts.getMode() !== "bypassPermissions") return "ask";
    return "allow";
  }

  async requestBatch(requests: ApprovalRequest[]): Promise<Map<string, boolean>> {
    const root = this.opts.getWorkspaceRoot();
    const keys = new Map<string, ReturnType<typeof rememberKey>>();
    const enriched = requests.map((r) => {
      const v = this.verdict(r.toolName, r.argsJson ?? "{}");
      const key = rememberKey(v, r.toolName, r.argsJson ?? "{}", root);
      keys.set(r.id, key);
      return {
        ...r,
        dangerous: v.kind === "hardline",
        sensitive: v.kind === "hardline" || v.kind === "credential",
        noPersist: key === null,
        summary: [r.summary, [v.reason, key && `始终允许将记住:${"dir" in key ? `目录 ${key.dir}` : key.rule}`].filter(Boolean).join(" · ")]
          .filter(Boolean).join("\n"),
      };
    });
    const decisions = await this.opts.prompt(enriched);
    const out = new Map<string, boolean>();
    for (const r of enriched) {
      const d = decisions.get(r.id) ?? "deny";
      const key = keys.get(r.id);
      if ((d === "session" || d === "always") && key) {
        if ("rule" in key) {
          if (!this.grants.rules.includes(key.rule)) this.grants.rules.push(key.rule);
          if (d === "always") await this.opts.persistRule(key.rule);
        } else {
          if (!this.grants.dirs.includes(key.dir)) this.grants.dirs.push(key.dir);
          if (d === "always") await this.opts.persistDir(key.dir);
        }
      }
      out.set(r.id, d !== "deny");
    }
    return out;
  }
}
