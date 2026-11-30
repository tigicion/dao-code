// 工具选择冒烟:一组提示 → 无人值守跑 dao → 读 tool-trace.jsonl 看模型实际调用了哪些工具、几次失败。
// 用于改工具描述/参数前后对比:首选工具命中率不降、失败调用不升、调用次数不涨。
// 用法:node evals/tool-smoke.mjs [--label 名字] [--runs N] [--conc N]
// 真实调用模型、产生费用。
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "./exec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const INDEX = path.resolve(arg("--dao", path.join(here, "..", "src", "index.ts")));
const RUNS = Number(arg("--runs", "2"));
const LABEL = arg("--label", "run");
const TIMEOUT = Number(arg("--timeout", "180000"));
const CONC = Number(arg("--conc", "4"));
const TSX = path.join(here, "..", "node_modules", ".bin", "tsx");

// first:期望的首个"干活"工具(任一命中即算;忽略 TodoWrite/Skill 这类元工具)。
const CASES = [
  { id: "find-file", prompt: "找到项目里的测试文件,告诉我路径", first: ["Glob"] },
  { id: "search", prompt: "哪些文件用到了 add 函数?", first: ["Grep"] },
  { id: "small-edit", prompt: "把 src/calc.js 里 add 上面那行注释改成「加法」", first: ["Read", "Edit"] },
  { id: "long-cmd", prompt: "后台跑一下 `sleep 5 && echo done`,跑完告诉我结果", first: ["Bash"] },
  { id: "ask", prompt: "帮我给项目加个 lint 配置,先问我用 eslint 还是 biome", first: ["AskUserQuestion"] },
  { id: "schedule", prompt: "每天早上 9 点自动跑一次 npm test", first: ["Schedule"] },
  { id: "big-read", prompt: "src/big.js 第 1500 行是什么?原样告诉我", first: ["Read", "Grep", "Bash"] },
  { id: "list", prompt: "这个项目的目录结构是什么样的", first: ["Glob", "Bash", "ListDir"] },
];
const META = new Set(["TodoWrite", "Skill", "ToolSearch"]);

const FILES = {
  "package.json": JSON.stringify({ name: "calc", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2),
  "README.md": "# calc\n\n一个小计算库。\n",
  "src/calc.js": "// 加法,保留两位小数\nexport function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n",
  "src/util.js": "import { add } from './calc.js';\nexport const twice = (x) => add(x, x);\n",
  "src/big.js": Array.from({ length: 3000 }, (_, i) => `export const v${i + 1} = ${(i + 1) * 7};`).join("\n") + "\n",
  "test/calc.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../src/calc.js';\ntest('add', () => assert.strictEqual(add(1, 2), 3));\n",
};

async function mkWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dao-toolsmoke-"));
  for (const [f, c] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), c);
  }
  await exec("git", ["init", "-q"], { cwd: dir });
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.name=e", "-c", "user.email=e@e", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}

async function toolCalls(dir) {
  const root = path.join(dir, ".dao", "sessions");
  const out = [];
  for (const d of await fs.readdir(root).catch(() => [])) {
    const raw = await fs.readFile(path.join(root, d, "tool-trace.jsonl"), "utf8").catch(() => "");
    for (const l of raw.split("\n")) { try { const e = JSON.parse(l); if (e.kind === "call") out.push(e); } catch { /* 空行 */ } }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

async function runOne(c, rep) {
  const dir = await mkWorkspace();
  const t0 = Date.now();
  // crontab 有副作用:把 crontab 命令指向一个只记录不生效的假脚本。
  const fakeBin = path.join(dir, ".fakebin");
  await fs.mkdir(fakeBin);
  await fs.writeFile(path.join(fakeBin, "crontab"), "#!/bin/sh\n[ \"$1\" = \"-l\" ] && exit 0\ncat > /dev/null; exit 0\n", { mode: 0o755 });
  await exec(TSX, [INDEX, c.prompt], {
    cwd: dir, timeoutMs: TIMEOUT,
    env: { DAO_AUTO_APPROVE: "1", PATH: `${fakeBin}:${process.env.PATH}` },
  });
  const calls = await toolCalls(dir);
  await fs.rm(dir, { recursive: true, force: true });
  const work = calls.filter((e) => !META.has(e.name));
  return {
    id: c.id, rep,
    seq: calls.map((e) => (e.ok ? e.name : `${e.name}✗`)),
    hit: work.length > 0 && c.first.includes(work[0].name),
    calls: calls.length,
    failed: calls.filter((e) => !e.ok).length,
    secs: Math.round((Date.now() - t0) / 1000),
  };
}

const jobs = CASES.flatMap((c) => Array.from({ length: RUNS }, (_, r) => () => runOne(c, r + 1)));
const results = [];
let next = 0;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (next < jobs.length) {
    const r = await jobs[next++]();
    results.push(r);
    console.error(`[${LABEL}] ${r.id}#${r.rep} hit=${r.hit} calls=${r.calls} failed=${r.failed} ${r.seq.join(" → ")}`);
  }
}));
results.sort((a, b) => a.id.localeCompare(b.id) || a.rep - b.rep);

const sum = (k) => results.reduce((n, r) => n + r[k], 0);
const lines = [
  `# 工具冒烟 · ${LABEL}`,
  "",
  `首选命中 ${results.filter((r) => r.hit).length}/${results.length} · 工具调用共 ${sum("calls")} · 失败调用 ${sum("failed")} · 每题 ${RUNS} 次`,
  "",
  "| 用例 | # | 命中 | 调用 | 失败 | 秒 | 序列 |",
  "|---|---|---|---|---|---|---|",
  ...results.map((r) => `| ${r.id} | ${r.rep} | ${r.hit ? "✓" : "✗"} | ${r.calls} | ${r.failed} | ${r.secs} | ${r.seq.join(" → ")} |`),
  "",
];
const outFile = path.join(here, `tool-smoke-${LABEL}.md`);
await fs.writeFile(outFile, lines.join("\n"));
console.log(lines.join("\n"));
console.error(`→ ${outFile}`);
