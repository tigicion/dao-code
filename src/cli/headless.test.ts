import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { readStdinPrompt, runHeadless } from "./headless.js";
import { Session } from "../session/session.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import type { SessionStore } from "../session/log.js";
import type { Runtime } from "./runtime.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fakeRuntime(root: string) {
  const session = new Session("SYS", "test-model");
  const backgroundRuntime = new BackgroundRuntime([], root);
  const runMainTurn = vi.fn(async () => {
    session.messages.push({ role: "assistant", content: "0.6.0" });
    return { kind: "completed" as const };
  });
  const rt = {
    opts: { continue: false },
    session,
    workspaceRoot: root,
    sessionsDir: path.join(root, ".dao", "sessions"),
    systemPrompt: "SYS",
    backgroundRuntime,
    hooks: [],
    state: {} as Runtime["state"],
    bindStore: async (store: SessionStore) => { rt.state.store = store; },
    injectSessionStart: async () => {},
    gateUserPrompt: async () => ({ blocked: false }),
    runMainTurn,
  };
  return { rt: rt as unknown as Runtime, session, runMainTurn };
}

describe("headless", () => {
  it("非 TTY 且无参数时 stdin 全文作为一次性提示", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "dao-headless-"));
    dirs.push(root);
    const prompt = await readStdinPrompt(Readable.from(["版本号", "是多少\n第二行\n"]));
    expect(prompt).toBe("版本号是多少\n第二行");

    const { rt, session, runMainTurn } = fakeRuntime(root);
    const out: string[] = [];
    await runHeadless(rt, prompt, (s) => out.push(s));

    expect(runMainTurn).toHaveBeenCalledTimes(1);
    const users = session.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual([prompt]);
    // 会话产物与交互态一致:state.json 落盘并含本次提示
    const [id] = readdirSync(rt.sessionsDir);
    const state = JSON.parse(readFileSync(path.join(rt.sessionsDir, id!, "state.json"), "utf8"));
    expect(JSON.stringify(state.messages)).toContain("版本号是多少");
  });

  it("-c <id> 指向只有 session.db 没有 state.json 的旧会话:给出无法续写提示并失败退出,不跑回合", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "dao-headless-"));
    dirs.push(root);
    const { rt, runMainTurn } = fakeRuntime(root);
    (rt.opts as { continue: boolean; resumeId?: string }).continue = true;
    (rt.opts as { continue: boolean; resumeId?: string }).resumeId = "legacy";
    mkdirSync(path.join(rt.sessionsDir, "legacy"), { recursive: true });
    writeFileSync(path.join(rt.sessionsDir, "legacy", "session.db"), "sqlite");
    await expect(runHeadless(rt, "继续", () => {})).rejects.toThrow(/legacy.*state\.json/);
    expect(runMainTurn).not.toHaveBeenCalled();
    expect(readdirSync(rt.sessionsDir)).toEqual(["legacy"]); // 没有另起新会话
  });

  it("stdin 是终端(只重定向了 stdout)时先往 stderr 提示在等输入,而不是静默挂起", async () => {
    const tty = Object.assign(Readable.from(["你好\n"]), { isTTY: true });
    const hints: string[] = [];
    expect(await readStdinPrompt(tty, (s) => hints.push(s))).toBe("你好");
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatch(/Ctrl-D/);
    const piped: string[] = [];
    await readStdinPrompt(Readable.from(["x"]), (s) => piped.push(s));
    expect(piped).toEqual([]);
  });

  it("空 stdin 得到空提示", async () => {
    expect(await readStdinPrompt(Readable.from([" \n"]))).toBe("");
  });
});
