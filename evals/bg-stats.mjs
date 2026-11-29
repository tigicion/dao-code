#!/usr/bin/env node
// 后台/子代理评测统计:离线读 evals/runs/<id>/run-N/{meta.json,trace/},统计等待行为与开销。
// 用法:node evals/bg-stats.mjs <label> [taskIds...]  → 写 evals/bg-<label>.md
// 口径:
//  - mainRequests/subRequests:trace/cache.jsonl 中 depth===0 / depth>=1 的模型请求数;token 求和。
//  - toolCalls/waitCalls/sleepCalls/agentCalls:只数 trace/events.jsonl 里主代理 assistant 消息的 toolCalls。
//  - wallMs:events.jsonl 首末 ts 差。events.jsonl 缺失/为空 → incomplete。
//  - idleWaitTurns(纯等待回合):state.json 里「后台结果消息 → 无工具调用的助手回复 → 又一条后台结果」
//    中间那条回复,即模型只说"收到,继续等"就让出的回合。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 旧实现 + 新实现的等待类工具名(新旧用同一套题对比)。
export const WAIT_TOOLS = new Set(["TaskWait", "TaskOutput", "TaskList", "TaskGet", "BashOutput", "JobOutput"]);
// args 可能被截断成非法 JSON,用子串匹配而非 JSON.parse。
const SLEEP_RE = /\bsleep\s+\d/;

async function readJsonl(file) {
  let raw;
  try { raw = await fs.readFile(file, "utf8"); } catch { return []; }
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 被截断的最后一行:跳过 */ }
  }
  return rows;
}

export async function statsFromTrace(traceDir) {
  const s = { incomplete: false, idleWaitTurns: 0, mainRequests: 0, subRequests: 0, toolCalls: 0, waitCalls: 0, sleepCalls: 0, agentCalls: 0, promptTokens: 0, completionTokens: 0, wallMs: 0, model: "" };
  const usage = await readJsonl(path.join(traceDir, "cache.jsonl"));
  for (const u of usage) {
    if ((u.depth ?? 0) >= 1) s.subRequests++; else s.mainRequests++;
    s.promptTokens += u.prompt ?? 0;
    s.completionTokens += u.completion ?? 0;
  }
  s.model = [...new Set(usage.map((u) => u.model).filter(Boolean))].join(",");
  // 主代理工具调用来源:headless 会话只有 state.json(完整消息);交互会话另有 events.jsonl。
  const fromState = await callsFromState(traceDir);
  s.idleWaitTurns = await idleWaitTurnsFromState(traceDir);
  const events = fromState ? [] : await readJsonl(path.join(traceDir, "events.jsonl"));
  const calls = fromState ?? events.filter((e) => e.t === "assistant").flatMap((e) => e.toolCalls ?? []);
  if (!fromState && !events.length) return { ...s, incomplete: true };
  for (const c of calls) {
    s.toolCalls++;
    if (WAIT_TOOLS.has(c.name)) s.waitCalls++;
    if (c.name === "Agent") s.agentCalls++;
    if (c.name === "Bash" && SLEEP_RE.test(String(c.args ?? ""))) s.sleepCalls++;
  }
  const ts = (events.length ? events : usage).map((e) => e.ts).filter((t) => typeof t === "number");
  if (ts.length) s.wallMs = Math.max(...ts) - Math.min(...ts);
  return s;
}

const BG_DATA = "[后台任务数据";
const isBgData = (m) => m?.role === "user" && String(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")).startsWith(BG_DATA);
// 纯等待回合:后台结果 → 无工具调用的助手回复 → 又一条后台结果。无 state.json 记 0。
export async function idleWaitTurnsFromState(traceDir) {
  let st;
  try { st = JSON.parse(await fs.readFile(path.join(traceDir, "state.json"), "utf8")); } catch { return 0; }
  const ms = (st.messages ?? []).filter((m) => m.role !== "system");
  let n = 0;
  for (let i = 1; i + 1 < ms.length; i++)
    if (ms[i].role === "assistant" && !ms[i].tool_calls?.length && isBgData(ms[i - 1]) && isBgData(ms[i + 1])) n++;
  return n;
}

// state.json → [{name, args}];无文件/无 assistant 消息返回 null(退回 events.jsonl)。
async function callsFromState(traceDir) {
  let st;
  try { st = JSON.parse(await fs.readFile(path.join(traceDir, "state.json"), "utf8")); } catch { return null; }
  const assistants = (st.messages ?? []).filter((m) => m.role === "assistant");
  if (!assistants.length) return null;
  return assistants.flatMap((m) => (m.tool_calls ?? []).map((t) => ({ name: t.function?.name, args: t.function?.arguments })));
}

const RUNS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "runs");

async function collect(taskId) {
  const taskDir = path.join(RUNS_DIR, taskId);
  let entries = [];
  try { entries = await fs.readdir(taskDir); } catch { return []; }
  const runs = [];
  for (const name of entries.filter((n) => /^run-\d+$/.test(n)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))) {
    const dir = path.join(taskDir, name);
    let meta = {};
    try { meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")); } catch { /* 无 meta */ }
    runs.push({ run: name, pass: !!meta.pass, note: meta.note ?? "", ...(await statsFromTrace(path.join(dir, "trace"))) });
  }
  return runs;
}

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const f1 = (x) => x.toFixed(1);

export function renderReport(label, byTask) {
  const lines = [`# 后台评测:${label}`, "", `生成于 ${new Date().toISOString()}`, "",
    "| 题目 | 实际模型 | pass^k | 通过率 | 等待类调用 | 纯等待回合 | sleep | Agent 调用 | 主请求 | 子请求 | 工具调用 | 墙钟(s) | prompt tok | 不完整 |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"];
  for (const [id, runs] of byTask) {
    if (!runs.length) { lines.push(`| ${id} | | - | 无运行 | | | | | | | | | | |`); continue; }
    const m = (k) => f1(avg(runs.map((r) => r[k])));
    lines.push(`| ${id} | ${[...new Set(runs.map((r) => r.model))].join(";")} | ${runs.every((r) => r.pass) ? "✓" : "✗"} | ${runs.filter((r) => r.pass).length}/${runs.length} | ${m("waitCalls")} | ${m("idleWaitTurns")} | ${m("sleepCalls")} | ${m("agentCalls")} | ${m("mainRequests")} | ${m("subRequests")} | ${m("toolCalls")} | ${f1(avg(runs.map((r) => r.wallMs)) / 1000)} | ${Math.round(avg(runs.map((r) => r.promptTokens)))} | ${runs.filter((r) => r.incomplete).length} |`);
  }
  lines.push("", "## 每次运行", "", "| 题目 | run | pass | 等待 | 纯等待回合 | sleep | Agent | 主请求 | 子请求 | 工具 | 墙钟(s) | note |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [id, runs] of byTask) for (const r of runs) {
    lines.push(`| ${id} | ${r.run} | ${r.pass ? "✓" : "✗"} | ${r.waitCalls} | ${r.idleWaitTurns} | ${r.sleepCalls} | ${r.agentCalls} | ${r.mainRequests} | ${r.subRequests} | ${r.toolCalls} | ${f1(r.wallMs / 1000)} | ${(r.incomplete ? "[trace 不完整] " : "") + String(r.note).replace(/\|/g, "\\|").slice(0, 120)} |`);
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const [label, ...ids] = process.argv.slice(2);
  if (!label) { console.error("用法:node evals/bg-stats.mjs <label> [taskIds...]"); process.exit(1); }
  const taskIds = ids.length ? ids : (await fs.readdir(RUNS_DIR)).filter((n) => n.startsWith("bg-")).sort();
  const byTask = [];
  for (const id of taskIds) byTask.push([id, await collect(id)]);
  const md = renderReport(label, byTask);
  const out = path.join(path.dirname(RUNS_DIR), `bg-${label}.md`);
  await fs.writeFile(out, md, "utf8");
  console.log(md);
  console.log(`→ ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
