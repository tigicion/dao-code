import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackgroundStore } from "../session/background_store.js";
import { BackgroundRuntime } from "../agent/background_runtime.js";
import { handleInterrupt, onInterrupt, pauseOnInterrupt } from "./interrupt.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

describe("中断收尾", () => {
  it("SIGINT 处理:退出前后台状态已同步落成 paused(不再是 waiting)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dao-interrupt-"));
    const store = new BackgroundStore(dir, "session", { current: () => ({ host: "t", boot: "b", pid: 1, start: "s" }), alive: () => false });
    cleanups.push(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
    const runtime = new BackgroundRuntime(); runtime.bind(store);
    store.setState("waiting");
    cleanups.push(pauseOnInterrupt(runtime));
    let exitedWith: number | undefined;
    let stateAtExit: string | undefined;
    handleInterrupt(130, (code) => {
      exitedWith = code;
      stateAtExit = JSON.parse(readFileSync(path.join(dir, "background.json"), "utf8")).state;
    });
    expect(exitedWith).toBe(130);
    expect(stateAtExit).toBe("paused");
  });

  it("单个钩子抛错不影响其余钩子与退出;注销后不再调用", () => {
    const calls: string[] = [];
    const off1 = onInterrupt(() => { calls.push("a"); throw new Error("x"); });
    const off2 = onInterrupt(() => { calls.push("b"); });
    let code = 0;
    handleInterrupt(143, (c) => { code = c; });
    expect(calls).toEqual(["a", "b"]);
    expect(code).toBe(143);
    off1(); off2();
    handleInterrupt(130, () => {});
    expect(calls).toEqual(["a", "b"]);
  });
});
