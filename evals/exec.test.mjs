import { describe, it, expect } from "vitest";
import { exec, killAllChildren } from "./exec.mjs";

describe("exec", () => {
  it("超时会杀掉整个进程组(含孙进程),不会因孙进程占着管道而挂住", async () => {
    // sh 起一个后台孙进程 sleep 并持有 stdout;只杀 sh 的话管道不关,exec 永远不 resolve。
    const t0 = Date.now();
    const r = await exec("sh", ["-c", "sleep 30 & echo started; wait"], { timeoutMs: 500 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.out).toContain("started");
    expect(r.timedOut).toBe(true);
  }, 10_000);

  it("正常退出返回退出码与输出", async () => {
    const r = await exec("sh", ["-c", "echo hi; exit 3"], { timeoutMs: 5000 });
    expect(r).toMatchObject({ code: 3, timedOut: false });
    expect(r.out).toContain("hi");
  });

  it("killAllChildren 杀掉所有在跑的进程组(评测被 Ctrl+C 时兜底,防孤儿继续计费)", async () => {
    const p = exec("sh", ["-c", "sleep 30 & echo up; wait"], { timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 300));
    killAllChildren();
    const r = await p;
    expect(r.code === null || r.code !== 0).toBe(true);
  }, 10_000);
});
