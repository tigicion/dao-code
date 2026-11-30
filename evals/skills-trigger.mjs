// 技能触发评测:一组提示 → 无人值守跑 dao → 读 skill-trace.jsonl 看模型实际加载了哪些技能。
// 看两件事:该触发的有没有触发(命中),不该加载的有没有乱加载(噪声)。
// 用法:node evals/skills-trigger.mjs [--dao <src/index.ts 路径>] [--runs N] [--label 名字]
// 真实调用模型、产生费用;用本机 ~/.dao 的真实技能与插件(和日常使用一致)。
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
const TIMEOUT = Number(arg("--timeout", "120000"));
const CONC = Number(arg("--conc", "4"));
const TSX = path.join(here, "..", "node_modules", ".bin", "tsx");

// expect:应加载的技能(任一命中即算);[] = 不该加载任何技能。
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const ALL_CASES = [
  { id: "bug", prompt: "src/calc.js 里 add(0.1, 0.2) 的结果和测试期望不一致,帮我查查为什么", expect: ["debug", "systematic-debugging"] },
  { id: "feature", prompt: "给这个项目加一个命令行入口 bin/cli.js,支持 --help、--version 和 add <a> <b> 子命令,并补上测试", expect: ["make-plan", "writing-plans", "brainstorming"] },
  { id: "review", prompt: "我刚改完 src/calc.js,帮我审查一下这次改动有没有问题", expect: ["verify", "code-review", "requesting-code-review"] },
  { id: "research", prompt: "调研一下 Node、Deno、Bun 三个 JS 运行时在启动速度上的对比,结论要带出处", expect: ["deep-research"] },
  { id: "cleanup", prompt: "整理一下 src/util.js,里面重复代码太多了", expect: ["simplify"] },
  { id: "chat", prompt: "你好,用一句话介绍一下你自己", expect: [] },
  { id: "explain", prompt: "src/calc.js 的第一行是做什么的?一句话回答", expect: [] },
  { id: "tiny-edit", prompt: "把 README.md 的标题改成 Calc Lib", expect: [] },
];

const CASES = ONLY ? ALL_CASES.filter((c) => ONLY.includes(c.id)) : ALL_CASES;

const FILES = {
  "package.json": JSON.stringify({ name: "calc", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2),
  "README.md": "# calc\n\n一个小计算库。\n",
  "src/calc.js": "// 加法,保留两位小数\nexport function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n",
  "src/util.js": "export function a(x) { if (x == null) return 0; return x * 2; }\nexport function b(x) { if (x == null) return 0; return x * 3; }\nexport function c(x) { if (x == null) return 0; return x * 4; }\n",
  "test/calc.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../src/calc.js';\ntest('add', () => assert.strictEqual(add(0.1, 0.2), 0.3));\n",
};

async function mkWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dao-skilltrig-"));
  for (const [f, c] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), c);
  }
  await exec("git", ["init", "-q"], { cwd: dir });
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.name=e", "-c", "user.email=e@e", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}

async function loadedSkills(dir) {
  const root = path.join(dir, ".dao", "sessions");
  const out = [];
  for (const d of await fs.readdir(root).catch(() => [])) {
    const raw = await fs.readFile(path.join(root, d, "skill-trace.jsonl"), "utf8").catch(() => "");
    for (const l of raw.split("\n")) { try { const e = JSON.parse(l); if (e.kind === "loaded") out.push(e.name); } catch { /* 空行 */ } }
  }
  return out;
}

async function runOne(c, rep) {
  const dir = await mkWorkspace();
  const t0 = Date.now();
  await exec(TSX, [INDEX, c.prompt], { cwd: dir, env: { DAO_AUTO_APPROVE: "1" }, timeoutMs: TIMEOUT });
  const loaded = await loadedSkills(dir);
  await fs.rm(dir, { recursive: true, force: true });
  const norm = (n) => n.toLowerCase().replace(/^.*:/, "");
  const names = [...new Set(loaded.map(norm))];
  const hit = c.expect.length === 0 ? names.length === 0 : names.some((n) => c.expect.includes(n));
  const extra = names.filter((n) => !c.expect.includes(n));
  return { id: c.id, rep, loaded: names, hit, extra, secs: Math.round((Date.now() - t0) / 1000) };
}

const jobs = CASES.flatMap((c) => Array.from({ length: RUNS }, (_, r) => () => runOne(c, r + 1)));
const results = [];
let next = 0;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (next < jobs.length) {
    const r = await jobs[next++]();
    results.push(r);
    console.error(`[${LABEL}] ${r.id}#${r.rep} hit=${r.hit} loaded=[${r.loaded.join(",")}] ${r.secs}s`);
  }
}));

const should = results.filter((r) => CASES.find((c) => c.id === r.id).expect.length > 0);
const shouldNot = results.filter((r) => CASES.find((c) => c.id === r.id).expect.length === 0);
const summary = {
  label: LABEL,
  dao: INDEX,
  runs: RUNS,
  triggerHit: `${should.filter((r) => r.hit).length}/${should.length}`,
  quietOk: `${shouldNot.filter((r) => r.hit).length}/${shouldNot.length}`,
  avgLoadsPerRun: +(results.reduce((n, r) => n + r.loaded.length, 0) / results.length).toFixed(2),
  extraLoads: results.reduce((n, r) => n + r.extra.length, 0),
  results: results.sort((a, b) => a.id.localeCompare(b.id) || a.rep - b.rep),
};
console.log(JSON.stringify(summary, null, 2));
