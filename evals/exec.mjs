// 评测用子进程执行器:返回 {code, out, timedOut}。
import { spawn } from "node:child_process";

// 在跑的子进程组(pid)。detached 后终端 Ctrl+C 不会传到子进程组,需父进程退出时显式清理。
const live = new Set();

function killGroup(child) {
  try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } }
}

export function killAllChildren() {
  for (const c of live) killGroup(c);
}

let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on("exit", killAllChildren);
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => { killAllChildren(); process.exit(130); });
}

export function exec(cmd, args, { cwd, input, env, timeoutMs = 180000 } = {}) {
  hookExit();
  return new Promise((resolve) => {
    // detached:子进程自成进程组。超时杀整组——只杀直接子进程(如 tsx 外壳)会留下孙进程(真正的 dao)
    // 成为孤儿继续跑并占着 stdout 管道,close 永不触发,评测挂死。
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true });
    live.add(child);
    let out = "";
    let timedOut = false;
    child.stdout?.on("data", (d) => (out += d.toString()));
    child.stderr?.on("data", (d) => (out += d.toString()));
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    if (input) child.stdin.write(input);
    child.stdin?.end();
    const done = (r) => { clearTimeout(timer); live.delete(child); resolve(r); };
    child.on("close", (code) => done({ code, out, timedOut }));
    child.on("error", (e) => done({ code: 127, out: String(e), timedOut }));
  });
}
