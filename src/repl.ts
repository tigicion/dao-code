import type { SessionScheduler } from "./agent/session_scheduler.js";
import { dispatchCommand } from "./commands/commands.js";
import { commandNeedsPause } from "./commands/scheduling.js";
import type { Session } from "./session/session.js";
import type { Provider } from "./config/profiles.js";

export interface ReplDeps {
  command?: (line:string)=>Promise<{handled:boolean;output?:string;exit?:boolean}>;
  scheduler?: SessionScheduler;
  session: Session;
  // 读一行用户输入;EOF 返回 null。
  readLine: () => Promise<string | null>;
  // 在 session 上跑一个回合(由 index 绑定真实依赖)。
  runTurn: () => Promise<void>;
  // 执行一次压缩(由 index 绑定:压缩 session.messages 并打印结果)。
  compact: () => Promise<void>;
  write: (s: string) => void;
  // UserPromptSubmit 钩子裁决(由 index 绑定;省略=不裁决):
  // blocked 则跳过本回合;additionalContext 作上下文注入。在每个真实提示入回合前调用。
  gateUserPrompt?: (text: string) => Promise<{ blocked: boolean; reason?: string; additionalContext?: string }>;
  // 真实用户消息入回合前回调(由 index 绑定 replyChallenge.onUserMessage;省略=不处理)。
  onUserMessage?: (text: string) => void;
  // 当前生效 provider 的实时读取(/model 按 provider 校验/循环用);省略 = 按 deepseek 处理。
  getProvider?: () => Provider;
}

export async function runRepl(deps: ReplDeps): Promise<void> {
  for (;;) {
    const line = await deps.readLine();
    if (line === null) { await deps.scheduler?.finished(); return; } // EOF
    if (deps.scheduler && commandNeedsPause(line)) {
      // Mutating commands run only after the active model/tool batch has stopped.
      deps.scheduler.pause();
      await deps.scheduler.settled();
      if (/^\/clear\b/.test(line)) deps.scheduler.reset();
    }
    let custom: Awaited<ReturnType<NonNullable<ReplDeps["command"]>>> | undefined;
    try {custom=await deps.command?.(line);}catch(error){deps.write(String(error)+"\n");continue;}
    const cmd = custom?.handled ? custom : dispatchCommand(line, deps.session, deps.getProvider?.());
    if (cmd.handled) {
      if ("compact" in cmd && cmd.compact) {
        await deps.compact();
        continue;
      }
      if (cmd.output) deps.write(cmd.output + "\n");
      if (cmd.exit) return;
      continue;
    }
    if (!line.trim()) continue;
    if (deps.scheduler) { deps.scheduler.submit(line); continue; }
    if (deps.gateUserPrompt) {
      const up = await deps.gateUserPrompt(line);
      if (up.blocked) { deps.write(`[提交被 hook 阻止] ${up.reason || ""}\n`); continue; }
      deps.session.addUser(line);
      if (up.additionalContext) deps.session.messages.push({ role: "system", content: `[hook 注入的上下文]\n${up.additionalContext}` });
    } else {
      deps.session.addUser(line);
    }
    deps.onUserMessage?.(line); // 路径①:命中相似度门则异步唤起审视者(非阻塞)
    await deps.runTurn();
  }
}
