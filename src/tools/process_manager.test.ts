import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { spawnSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processManager } from "./process_manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url)); // ESM 无内置 __dirname

async function waitExited(id: string, timeoutMs = 3000) {
  const start = Date.now();
  let stdout = "";
  while (Date.now() - start < timeoutMs) {
    const r = processManager.poll(id);
    stdout += r.stdout;
    if (r.status === "exited") return { ...r, stdout };
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error("timed out waiting for exit");
}

let workDir: string;

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "dao-bgproc-"));
});

afterEach(async () => {
  processManager.reset();
  await fs.rm(workDir, { recursive: true, force: true });
});

describe("processManager", () => {
  it("runs a background command and collects its output until exit", async () => {
    const id = processManager.start("echo bg-hello", workDir);
    expect(id).toMatch(/^proc-\d+$/);
    const r = await waitExited(id);
    expect(r.status).toBe("exited");
    expect(r.stdout).toContain("bg-hello");
    expect(r.exitCode).toBe(0);
  });

  it("drains buffered output on each poll (reads only new bytes since last read)", async () => {
    const id = processManager.start("echo one", workDir);
    await waitExited(id);
    const again = processManager.poll(id);
    expect(again.stdout).toBe("");
  });

  it("kills a long-running process", async () => {
    const id = processManager.start("sleep 30", workDir);
    processManager.kill(id);
    const r = await waitExited(id);
    expect(r.status).toBe("exited");
  });

  it("切换会话后不列出、不能查询或误停上一会话的后台进程(含 Ctrl+B 转入后台的)", async () => {
    processManager.setSession("session-a");
    const started = processManager.start("sleep 5", workDir);
    const child = spawn("sleep", ["5"], { detached: true });
    const adopted = processManager.adopt(child, "sleep 5 (ctrl+b)", workDir, { stdout: "", stderr: "" });
    expect(processManager.list().map((p) => p.id)).toEqual(expect.arrayContaining([started, adopted]));
    processManager.setSession("session-b");
    expect(processManager.list()).toEqual([]);
    expect(processManager.runningCount()).toBe(0);
    expect(() => processManager.poll(adopted)).toThrow(/未知后台进程/);
    expect(() => processManager.kill(adopted)).toThrow(/未知后台进程/);
    processManager.setSession("session-a");
    expect(processManager.poll(adopted).status).toBe("running");
    processManager.setSession(undefined);
  });
  it("throws on unknown id", () => {
    expect(() => processManager.poll("proc-999")).toThrow(/未知后台进程/);
    expect(() => processManager.kill("proc-999")).toThrow(/未知后台进程/);
  });

  // 回归测试:此前用 pipe 收集 stdout/stderr,父进程(DAO 自身)退出时 pipe 被关闭,
  // 子进程下次写 stdout 就会 SIGPIPE 死掉——这是"服务在 DAO 自测时活着、退出后再连就没了"的真实成因。
  // 这里真实起一个独立子进程(模拟 DAO 自身的一次调用),让它内部再起一个后台孙进程后自己正常退出,
  // 断言孙进程在"父进程"(这个独立子进程)已经彻底退出之后依然存活、且日志仍在持续写入。
  it("后台进程在启动它的父进程退出后依然存活(真实跨进程验证,不只是本进程内的 mock)", async () => {
    const script = path.join(workDir, "spawn-and-exit.ts");
    const pidFile = path.join(workDir, "grandchild.pid");
    const logFile = path.join(workDir, "grandchild-log-path.txt");
    await fs.writeFile(
      script,
      `
      import { processManager } from ${JSON.stringify(path.resolve(__dirname, "process_manager.ts"))};
      import { writeFileSync } from "node:fs";
      (async () => {
        const id = processManager.start("sleep 0.3 && echo alive-after-parent-exit && sleep 5", ${JSON.stringify(workDir)});
        // 给一点时间让子进程真正 spawn 出来、拿到系统 pid,再读内部状态。
        await new Promise((r) => setTimeout(r, 100));
        const p = (processManager as any).procs.get(id);
        writeFileSync(${JSON.stringify(pidFile)}, String(p.child.pid));
        writeFileSync(${JSON.stringify(logFile)}, p.stdoutPath);
        process.exit(0); // 模拟 DAO 自身这一轮调用正常结束退出
      })();
      `,
    );
    const tsx = path.resolve(__dirname, "../../node_modules/.bin/tsx");
    const res = spawnSync(tsx, [script], { encoding: "utf8", timeout: 10000 });
    expect(res.status).toBe(0);

    const pid = Number(await fs.readFile(pidFile, "utf8"));
    const stdoutPath = await fs.readFile(logFile, "utf8");

    // "父进程"(那个独立子进程)此刻已经彻底退出了(spawnSync 已返回)。
    // 孙进程理应仍然存活——用信号 0 探活(不实际发信号,只检查进程是否还在)。
    expect(() => process.kill(pid, 0)).not.toThrow();

    // 等它跑完那句 echo,确认日志文件在父进程退出之后依然被正常写入(没有半路 SIGPIPE 崩掉)。
    const start = Date.now();
    let content = "";
    while (Date.now() - start < 3000) {
      content = await fs.readFile(stdoutPath, "utf8").catch(() => "");
      if (content.includes("alive-after-parent-exit")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(content).toContain("alive-after-parent-exit");

    // 收尾,别留下真跑着的进程。
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  });

  // ── 后台 shell 完成通知 ──

  it("进程退出时自动入队完成通知", async () => {
    const id = processManager.start("echo done", workDir);
    await waitExited(id);
    const notes = processManager.drainNotifications();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("<task-notification>");
    expect(notes[0]).toContain(`<task-id>${id}</task-id>`);
    expect(notes[0]).toContain("completed");
    expect(notes[0]).toContain("exit code 0");
  });

  it("非零退出码标记为 failed", async () => {
    const id = processManager.start("exit 3", workDir);
    await waitExited(id);
    const notes = processManager.drainNotifications();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("failed");
    expect(notes[0]).toContain("exit code 3");
  });

  it("drainNotifications 后清空(不重复投递)", async () => {
    const id = processManager.start("echo once", workDir);
    await waitExited(id);
    expect(processManager.drainNotifications()).toHaveLength(1);
    expect(processManager.drainNotifications()).toHaveLength(0);
    expect(processManager.hasShellNotifications()).toBe(false);
  });

  it("进程退出时触发 onChange 回调", async () => {
    let calls = 0;
    processManager.onChange(() => { calls++; });
    const id = processManager.start("echo trigger", workDir);
    await waitExited(id);
    // start 不触发 onChange(只有退出时触发),至少 1 次(exit 事件)
    expect(calls).toBeGreaterThanOrEqual(1);
    processManager.onChange(() => {}); // 清除回调
  });

  it("kill 导致的退出也入队通知", async () => {
    const id = processManager.start("sleep 30", workDir);
    processManager.kill(id);
    await waitExited(id);
    const notes = processManager.drainNotifications();
    expect(notes).toHaveLength(1);
    // kill 发 SIGTERM,退出码非 0 -> failed
    expect(notes[0]).toContain("failed");
  });

  it("hasShellNotifications 在有通知时返回 true", async () => {
    expect(processManager.hasShellNotifications()).toBe(false);
    const id = processManager.start("echo check", workDir);
    await waitExited(id);
    expect(processManager.hasShellNotifications()).toBe(true);
    processManager.drainNotifications();
    expect(processManager.hasShellNotifications()).toBe(false);
  });

  // 回归测试:reset() 后,上一个会话残留进程的 exit 事件不应往新 notifications 数组里 push。
  // 此前 exit 回调里不检查 this.procs.has(id),reset() clear procs + 赋值新 notifications 数组后,
  // 延迟触发的 exit 事件会往新数组里 push 不该存在的通知,污染下一轮。
  it("reset() 后延迟触发的 exit 事件不污染新 notifications 数组", async () => {
    const id = processManager.start("echo pollute-test", workDir);
    await waitExited(id);
    processManager.drainNotifications(); // 清掉正常通知
    expect(processManager.hasShellNotifications()).toBe(false);
    // reset 后 exit 回调如果延迟触发,不应往新数组 push
    processManager.reset();
    // 给 exit 事件一点时间在事件循环里传播
    await new Promise((r) => setTimeout(r, 100));
    expect(processManager.hasShellNotifications()).toBe(false);
    expect(processManager.drainNotifications()).toHaveLength(0);
  });

  // ── adopt():接管已在跑的前台子进程(Ctrl+B 转后台用) ──

  describe("adopt", () => {
    it("接管一个已经在跑、已经产出过部分输出的真实子进程,poll() 能读到引导内容 + 后续新增内容", async () => {
      const child = spawn("sh", ["-c", "echo before-adopt; sleep 0.3; echo after-adopt; sleep 0.3; echo done"], { cwd: workDir });
      let buffered = "";
      child.stdout!.on("data", (d) => { buffered += d.toString(); });
      await new Promise<void>((resolve) => {
        const check = setInterval(() => { if (buffered.includes("before-adopt")) { clearInterval(check); resolve(); } }, 20);
      });
      child.stdout!.removeAllListeners("data"); // 模拟 exec_shell.ts 转交前先摘掉自己的监听器

      const id = processManager.adopt(child, "echo ...", workDir, { stdout: buffered, stderr: "" });
      expect(id).toMatch(/^proc-\d+$/);

      const r = await waitExited(id);
      expect(r.stdout).toContain("before-adopt"); // 引导内容(接管前已经产出的)
      expect(r.stdout).toContain("after-adopt"); // 接管后新增的内容也要读得到
      expect(r.stdout).toContain("done");
      expect(r.exitCode).toBe(0);
    });

    it("接管后可以用 kill() 正常终止", async () => {
      const child = spawn("sh", ["-c", "sleep 30"], { cwd: workDir, detached: true });
      const id = processManager.adopt(child, "sleep 30", workDir, { stdout: "", stderr: "" });
      processManager.kill(id);
      const r = await waitExited(id);
      expect(r.status).toBe("exited");
    });
  });

  // ── kill() 对包管理器命令的 dpkg 自动恢复(与 exec_shell.ts 前台 abort 路径同一个根因) ──
  //
  // 真实撞见(2026-08-03,pytorch-model-cli 复测):模型后台起了两次 apt-get install gcc
  // (第一次还没确认完成又起了第二次),KillShell 杀掉其中一个,dpkg 锁没释放,验收阶段
  // 自己要装的 curl/uv 全部因为 "Could not get lock /var/lib/dpkg/lock-frontend" 失败。
  // exec_shell.ts 里已经有一套"apt-get 被中断打断 → 自动 dpkg --configure -a 修复"的逻辑,
  // 但那套逻辑只挂在前台 abort 分支——KillShell(杀后台进程)完全没有触发过。
  describe("kill() 对包管理器命令的自动恢复", () => {
    it("kill 一个非包管理器的后台命令 → 不触发 dpkg 恢复,返回 undefined", async () => {
      const id = processManager.start("sleep 30", workDir);
      const recovery = await processManager.kill(id);
      expect(recovery).toBeUndefined();
    });

    it("kill 一个后台 apt-get 命令 → 尝试 dpkg --configure -a 修复,返回结果说明", async () => {
      const id = processManager.start("apt-get install foo & sleep 30", workDir);
      const recovery = await processManager.kill(id);
      expect(recovery).toMatch(/\[自动恢复(失败)?\]/);
      expect(recovery).toContain("dpkg --configure -a");
    });

    it("未知 id 仍然同步抛错(不受 dpkg 恢复逻辑影响)", () => {
      expect(() => processManager.kill("proc-999")).toThrow(/未知后台进程/);
    });
  });
});
