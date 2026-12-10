import { describe, it, expect, afterEach } from "vitest";
import { execShellTool } from "./exec_shell.js";
import { processManager } from "./process_manager.js";
import { createForegroundRegistry } from "../tui/foreground_registry.js";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

afterEach(() => processManager.reset());
const ctx = { workspaceRoot: process.cwd() };

describe("Bash tool", () => {
  it("runs a foreground command and returns stdout + exit code", async () => {
    const out = await execShellTool.handler({ command: "echo fg-hello" }, ctx);
    expect(out).toContain("fg-hello");
    expect(out).toContain("[exit 0,");
  });

  it("service=true 必须配合 background=true;后台常驻服务的执行事件带 service 标记", async () => {
    expect(await execShellTool.handler({ command: "echo x", service: true }, ctx)).toMatch(/只能和 background=true 一起用/);
    const seen: boolean[] = [];
    const off = processManager.subscribe((e) => { if (e.type === "started") seen.push(!!e.snapshot.service); });
    const out = await execShellTool.handler({ command: "tail -f /dev/null", background: true, service: true }, ctx);
    off();
    expect(out).toContain("常驻服务");
    expect(seen).toEqual([true]);
    processManager.reset();
  });

  it("reports a non-zero exit code without throwing", async () => {
    const out = await execShellTool.handler({ command: "sh -c 'exit 3'" }, ctx);
    expect(out).toContain("[exit 3,");
  });

  it("starts a background process and returns its id with auto-notify hint", async () => {
    const out = await execShellTool.handler({ command: "echo bg", background: true }, ctx);
    expect(out).toMatch(/id=proc-\d+/);
    expect(out).toContain("结束回合");
    expect(out).toContain("作为新消息送达");
    expect(out).not.toContain("TaskWait");
  });

  it("kills the foreground child on abort and returns promptly with [已中断]", async () => {
    const controller = new AbortController();
    const start = Date.now();
    const p = execShellTool.handler(
      { command: "sh -c 'sleep 5'" },
      { workspaceRoot: process.cwd(), signal: controller.signal },
    );
    // 给子进程一点启动时间再 abort,确认它被 SIGTERM 提前结束而非跑满 5s。
    setTimeout(() => controller.abort(), 100);
    const out = await p;
    const elapsed = Date.now() - start;
    expect(out).toContain("[已中断,");
    expect(elapsed).toBeLessThan(3000);
  });

  it("命令本身已退出、但拉起的孙进程还占着继承的 stdout 管道不放 → 仍能及时收尾,不会永久卡死", async () => {
    // 根因(真实撞见:terminal-bench mailman 任务,启动 postfix/mailman3 服务后 Bash
    // 卡死超过1500秒,直到外层 harbor 硬超时才被杀):Node 的 child.on("close") 要等 stdio
    // 流全部看到 EOF 才触发。命令本身(shell)很快退出了,但如果它拉起了一个没把 stdout/
    // stderr 重定向走的后台进程(继承了父进程管道),这个孙进程只要还活着就一直占着管道,
    // "close" 永远不会来——旧写法只监听 "close",Promise 因此永久卡住,即便前台超时/SIGTERM
    // 已经正确杀掉了能杀到的那部分进程组。这里用一个存活30秒的后台进程模拟"长期运行的服务"
    // (故意选一个远超测试超时的时长,不给"碰巧很快退出"留侥幸空间),断言 Bash 仍然
    // 在几百毫秒内正常收尾,而不是卡到 30 秒。
    const start = Date.now();
    const out = await execShellTool.handler(
      { command: "(sleep 30 &); echo shell-done" },
      ctx,
    );
    const elapsed = Date.now() - start;
    expect(out).toContain("shell-done");
    expect(out).toContain("[exit 0,");
    expect(elapsed).toBeLessThan(3000); // 远小于孙进程的 30s 存活时间,证明没有卡在等 close
  });

  it("纯 sleep 命令被拦截(反 sleep 探测,阈值 ≥2 秒)", async () => {
    const out = await execShellTool.handler({ command: "sleep 15" }, ctx);
    expect(out).toContain("不要用 sleep");
    expect(out).toContain("自动通知");
    expect(out).not.toContain("[exit");
  });

  it("sleep 2 秒也被拦截(阈值 ≥2,与 CC 对齐)", async () => {
    const out = await execShellTool.handler({ command: "sleep 2" }, ctx);
    expect(out).toContain("不要用 sleep");
  });

  it("sleep 1 秒不拦截(低于阈值,正常执行)", async () => {
    const out = await execShellTool.handler({ command: "sleep 1" }, ctx);
    expect(out).not.toContain("不要用 sleep");
  });

  it("复合 sleep 命令不拦截(如 sleep && echo)", async () => {
    const out = await execShellTool.handler({ command: "sleep 0.1 && echo done" }, ctx);
    expect(out).toContain("done");
    expect(out).toContain("[exit 0,");
  });

  it("Bash 执行 sqlite 命令前不生成 .dao-backup", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "exec-shell-test-"));
    const main = path.join(dir, "main.db");
    writeFileSync(main, "content");
    const out = await execShellTool.handler({ command: `wc -c ${main}` }, ctx);
    expect(out).toContain("[exit 0,");
    expect(readdirSync(dir)).toEqual(["main.db"]);
  });

  it("declares exec capability and required approval", () => {
    expect(execShellTool.capability).toBe("exec");
    expect(execShellTool.approval).toBe("required");
    expect(execShellTool.name).toBe("Bash");
  });

  describe("Ctrl+B 转后台", () => {
    it("注册表触发转后台回调后,工具调用立即返回已转后台文本,不等命令跑完", async () => {
      const registry = createForegroundRegistry();
      const start = Date.now();
      const resultPromise = execShellTool.handler(
        { command: "true && sleep 5 && echo done" }, // 前缀 "true &&" 避开反 sleep 轮询拦截(该拦截只匹配【以 sleep 开头】的命令)
        { ...ctx, foregroundRegistry: registry },
      );
      // 等一小段时间确保命令已经真正 spawn 起来,再模拟用户按 Ctrl+B
      await new Promise((r) => setTimeout(r, 100));
      const n = registry.convertAll();
      expect(n).toBe(1);
      const result = await resultPromise;
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(4000); // 没有傻等 5 秒
      expect(result).toContain("已转后台");
      expect(processManager.runningCount()).toBe(1); // 进程被 processManager 接管、还在跑
    });

    it("命令跑得很快、自己结束了之后,注册表里已经没有它了(convertAll 触发不到)", async () => {
      const registry = createForegroundRegistry();
      const result = await execShellTool.handler(
        { command: "echo fast" },
        { ...ctx, foregroundRegistry: registry },
      );
      expect(result).toContain("fast");
      expect(registry.convertAll()).toBe(0); // 已经在 finish() 里反注册了
    });

    // 端到端验证(计划 Task 6):转后台不是"打断"——命令在后台完整跑完,期间产出的全部输出都要能读到,
    // 一个字节都不能因为转后台这个动作丢失。这是这个功能最核心的价值点,必须亲眼断言到,不能只信任
    // 上面两条单测里"进程还在跑"这个中间状态。
    it("真实验证:转后台之后命令在后台完整跑完,期间的全部输出都读得到,不是被打断", async () => {
      const registry = createForegroundRegistry();
      const resultPromise = execShellTool.handler(
        { command: "true && (echo tick-1; sleep 0.3; echo tick-2; sleep 0.3; echo tick-3; sleep 0.3; echo ALL_DONE)" },
        { ...ctx, foregroundRegistry: registry },
      );
      await new Promise((r) => setTimeout(r, 100)); // 等 tick-1 大概率已经产出,再按 Ctrl+B
      registry.convertAll();
      const result = await resultPromise;
      const idMatch = /已转后台\(id=(proc-\d+)\)/.exec(result);
      expect(idMatch).not.toBeNull();
      const id = idMatch![1]!;

      // 等它在后台真正跑完(不是又傻等,是轮询到 exited 为止,上限给够)
      const start = Date.now();
      let combined = "";
      let status: "running" | "exited" = "running";
      while (Date.now() - start < 3000) {
        const r = processManager.poll(id);
        combined += r.stdout;
        status = r.status;
        if (status === "exited") break;
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(status).toBe("exited");
      expect(combined).toContain("tick-1");
      expect(combined).toContain("tick-2");
      expect(combined).toContain("tick-3");
      expect(combined).toContain("ALL_DONE"); // 转后台之后产出的内容,证明命令没有被打断,是真的在后台跑完的
    });
  });
});
