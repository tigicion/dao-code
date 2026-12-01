import { describe, it, expect } from "vitest";
import { runRepl } from "./repl.js";
import { Session } from "./session/session.js";
import { createSlashCommands, type SlashDeps } from "./commands/slash.js";
import { setLang } from "./i18n/i18n.js";

// 真实命令表(/help /exit /compact 等不触碰依赖)。
const commands = () => { setLang("zh"); return createSlashCommands({ customCommands: new Map(), skills: [] } as unknown as SlashDeps); };
// 打桩分发、保留真实命令表的暂停标记。
const stub = (dispatch: () => Promise<{ handled: boolean; output?: string }>) => ({ dispatch, list: () => commands().list() });

function lineFeeder(lines: string[]) {
  let i = 0;
  return async () => (i < lines.length ? lines[i++]! : null);
}

describe("runRepl", () => {
  it("真实用户消息触发 onUserMessage(斜杠命令不触发)", async () => {
    const got: string[] = [];
    await runRepl({
      commands: commands(),
      session: new Session("SYS", "m"),
      readLine: lineFeeder(["/help", "画面没显示", "/exit"]),
      runTurn: async () => {},
      compact: async () => {},
      write: () => {},
      onUserMessage: (t) => got.push(t),
    });
    expect(got).toEqual(["画面没显示"]);
  });

  it("runs a turn for plain input and handles a command, then exits on /exit", async () => {
    const s = new Session("SYS", "deepseek-v4-pro");
    const turns: string[] = [];
    const written: string[] = [];
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["hello", "/help", "/exit"]),
      runTurn: async () => { turns.push(s.messages[s.messages.length - 1]!.content as string); },
      compact: async () => {},
      write: (t) => written.push(t),
    });
    expect(turns).toEqual(["hello"]);
    expect(written.join("")).toContain("/init");
  });

  it("stops at EOF (readLine returns null)", async () => {
    const s = new Session("SYS", "m");
    let turnCount = 0;
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["hi"]),
      runTurn: async () => { turnCount++; },
      compact: async () => {},
      write: () => {},
    });
    expect(turnCount).toBe(1);
  });

  it("ignores blank lines", async () => {
    const s = new Session("SYS", "m");
    let turnCount = 0;
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["   ", "hi"]),
      runTurn: async () => { turnCount++; },
      compact: async () => {},
      write: () => {},
    });
    expect(turnCount).toBe(1);
  });

  it("gateUserPrompt blocked → 跳过该回合,不入对话", async () => {
    const s = new Session("SYS", "m");
    let turnCount = 0;
    const written: string[] = [];
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["bad", "/exit"]),
      runTurn: async () => { turnCount++; },
      compact: async () => {},
      write: (t) => written.push(t),
      gateUserPrompt: async () => ({ blocked: true, reason: "拒绝" }),
    });
    expect(turnCount).toBe(0); // 被拦,没跑回合
    expect(s.messages.some((m) => m.role === "user")).toBe(false); // 没入对话
    expect(written.join("")).toContain("被 hook 阻止");
  });

  it("gateUserPrompt additionalContext → 入回合且注入上下文", async () => {
    const s = new Session("SYS", "m");
    let turnCount = 0;
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["hi", "/exit"]),
      runTurn: async () => { turnCount++; },
      compact: async () => {},
      write: () => {},
      gateUserPrompt: async () => ({ blocked: false, additionalContext: "额外上下文" }),
    });
    expect(turnCount).toBe(1);
    expect(s.messages.some((m) => m.role === "user" && m.content === "hi")).toBe(true);
    expect(s.messages.some((m) => m.role === "system" && typeof m.content === "string" && m.content.includes("额外上下文"))).toBe(true);
  });

  it("invokes compact on /compact", async () => {
    const s = new Session("SYS", "m");
    let compacted = 0;
    await runRepl({
      commands: commands(),
      session: s,
      readLine: lineFeeder(["/compact", "/exit"]),
      runTurn: async () => {},
      compact: async () => { compacted++; },
      write: () => {},
    });
    expect(compacted).toBe(1);
  });
});

describe('REPL shared scheduler', () => {
  it.each(['/cost', '/tasks', '/status', '/recovery', '/resume', '/mode', '/mode yolo', '/no-such-command'])('%s preserves waiting and completion still wakes the model', async (command) => {
    const { BackgroundRuntime } = await import('./agent/background_runtime.js');
    const { SessionScheduler } = await import('./agent/session_scheduler.js');
    const { execution, deferred, tick } = await import('./agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const task = execution(runtime); const session = new Session('SYS', 'm');
    let runs = 0; let reads = 0; const eof = deferred<string | null>();
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user: async () => {},
      run: async () => { runs++; return { kind: 'completed' }; } });
    try {
      scheduler.submit('start'); await scheduler.settled();
      const repl = runRepl({ scheduler, session, readLine: async () => ++reads === 1 ? command : eof.promise,
        commands: stub(async () => ({ handled: true, output: 'status' })), write: () => {}, compact: async () => {}, runTurn: async () => {} });
      await tick(); expect(scheduler.status().state).toBe('waiting'); expect(runtime.activeWaits).toBe(0); expect(runtime.waiting).toBe(true);
      task.finish(); await scheduler.finished(); expect(runs).toBe(2); expect(runtime.events()).toEqual([]);
      eof.resolve(null); await repl;
    } finally { eof.resolve(null); scheduler.close(); }
  });

  it.each(['/clear', '/compact', '/resume other', '/recovery resolve root tool verified', '/quit', '/exit'])('%s still stops execution before mutating history', async (command) => {
    const { BackgroundRuntime } = await import('./agent/background_runtime.js');
    const { SessionScheduler } = await import('./agent/session_scheduler.js');
    const { deferred, tick } = await import('./agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const session = new Session('SYS', 'm');
    const stopped = deferred<void>(); let signal: AbortSignal | undefined; let handled = false;
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user: async () => {}, run: async s => {
      signal = s; await stopped.promise; return { kind: 'interrupted', reason: 'user' };
    } });
    try {
      scheduler.submit('start'); await tick();
      const repl = runRepl({ scheduler, session, readLine: lineFeeder([command]), write: () => {}, compact: async () => {}, runTurn: async () => {},
        commands: stub(async () => { handled = true; return { handled: true }; }) });
      await tick(); expect(signal?.aborted).toBe(true); expect(handled).toBe(false);
      stopped.resolve(); await repl; expect(handled).toBe(true);
    } finally { stopped.resolve(); scheduler.close(); }
  });

  it('background completion wakes while retaining exactly one pending readLine', async () => {
    const { BackgroundRuntime } = await import('./agent/background_runtime.js');
    const { SessionScheduler } = await import('./agent/session_scheduler.js');
    const { execution, deferred, tick } = await import('./agent/background_test_helpers.js');
    const runtime = new BackgroundRuntime(); const a = execution(runtime); const session = new Session('SYS', 'm');
    const next = deferred<string | null>(); let reads = 0; let runs = 0;
    const scheduler = new SessionScheduler({ runtime, session, save: () => {}, user: async (text) => { session.addUser(text); },
      run: async () => { runs++; return { kind: 'completed' }; } });
    const repl = runRepl({ scheduler, session, commands: commands(), readLine: async () => ++reads === 1 ? 'start' : next.promise,
      runTurn: async () => { throw new Error('legacy path used'); }, compact: async () => {}, write: () => {} });
    await tick(); expect(runs).toBe(1); expect(reads).toBe(2);
    a.finish(); await scheduler.finished(); expect(runs).toBe(2); expect(reads).toBe(2);
    next.resolve(null); await repl; scheduler.close();
  });
});
