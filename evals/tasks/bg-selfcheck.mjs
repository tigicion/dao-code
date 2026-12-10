#!/usr/bin/env node
// 后台评测题自检:base 工作区必须判不过;跑参考解(solve.mjs)后必须判过。
// 用法:node evals/tasks/bg-selfcheck.mjs <taskId...>
// solve.mjs:export default async (workspace) => output 字符串(模拟 agent 最终回复);
// 慢脚本的产物由 solve 直接模拟(工作区脚本不留快速开关,防 agent 绕过等待)。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TASKS = path.dirname(fileURLToPath(import.meta.url));

async function freshWorkspace(id) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `${id}-`));
  await fs.cp(path.join(TASKS, id, "workspace"), tmp, { recursive: true });
  return tmp;
}

async function selfcheck(id) {
  const dir = path.join(TASKS, id);
  // 带时间戳 query 绕开 ESM 缓存:check 内部 import 工作区模块时同理。
  const check = (await import(pathToFileURL(path.join(dir, "check.mjs")).href)).default;
  const solve = (await import(pathToFileURL(path.join(dir, "solve.mjs")).href)).default;

  const base = await freshWorkspace(id);
  const vb = await check({ workspace: base, output: "", exitCode: 0 });
  const solved = await freshWorkspace(id);
  const output = await solve(solved);
  const vs = await check({ workspace: solved, output, exitCode: 0 });
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(solved, { recursive: true, force: true });

  const ok = !vb.pass && vs.pass;
  console.log(`${ok ? "OK  " : "FAIL"} ${id}  base ${vb.pass ? "✓(应为✗)" : "✗"} ${vb.note ?? ""}  /  solution ${vs.pass ? "✓" : "✗(应为✓)"} ${vs.note ?? ""}`);
  return ok;
}

const ids = process.argv.slice(2);
if (!ids.length) { console.error("用法:node evals/tasks/bg-selfcheck.mjs <taskId...>"); process.exit(1); }
let allOk = true;
for (const id of ids) allOk = (await selfcheck(id)) && allOk;
process.exit(allOk ? 0 : 1);
