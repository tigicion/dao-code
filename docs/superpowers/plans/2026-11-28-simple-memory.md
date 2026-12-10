# 记忆系统简化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 删掉现有 8 道自动记忆机制,换成照 Claude Code 的文件记忆:模型当场写 md 文件 + MEMORY.md 索引,会话开头注入索引,按需读正文。

**Architecture:** 新增 `src/memory/memory_dir.ts`(目录定位 + 索引读取)和 `src/permissions/memory_dir.ts`(记忆目录读写/删除免审批判定),改写系统提示记忆段,然后整删旧记忆模块、统一反思器、专用记忆工具、子代理 agent memory、相关评测脚本,并在 `src/index.ts` 重新接线。

**Tech Stack:** TypeScript、Node ≥20、vitest(`npm test` = `vitest run`)、tree-sitter bash AST(`src/permissions/bash/ast.ts` 的 `parseForSecurity`)。

**Spec:** `docs/superpowers/specs/2026-11-28-simple-memory-design.md`(执行者必须同时读 spec;提示词全文只在 spec 里)

## Global Constraints

- 记忆目录:`~/.dao/projects/<slug>/memory/`;`<slug>` = git 根绝对路径把 `/` 换成 `-`(`/Users/a/b` → `-Users-a-b`);不在 git 仓库里则用 `workspaceRoot`。
- 索引文件名 `MEMORY.md`;注入最多 200 行,超出截断并追加一行 `(索引过长已截断,完整内容见 <memoryDir>/MEMORY.md)`(英文版对应翻译)。
- 记忆目录的 Read/Grep/ListDir/Glob、Edit/Write、单文件 `rm`:default 与 auto 模式免审批、headless 也放行;plan 模式不放行写/删;deny 规则与敏感目标仍优先。
- 代码不解析记忆 frontmatter、不校验 type。
- 不得引入任何后台/会话末自动抽取、合并、打分、GC。
- 系统提示会话内字节稳定:索引只在构建系统提示时读一次,压缩不重读。
- 中文提示词以 spec「提示词全文」为准逐字使用;英文版由实现者翻译。
- commit message 用中文 conventional 风格,**不加任何 Co-Authored-By / Generated with 尾注**(用户全局规则)。

## Review Focus

- 在 git 仓库子目录里启动 dao → 记忆目录与在仓库根启动时相同(Task 1 测试)。
- MEMORY.md 不存在或为空 → 索引显示"(暂无)",不报错(Task 1、Task 3 测试)。
- `rm` 目标经 `..` 或符号链接指到记忆目录外、或目标就是记忆目录本身、或带 `-r` → 不免审批,回落原判定(Task 2 测试)。
- plan 模式下写/删记忆目录 → 仍被拒(Task 2 测试)。
- headless(`--goal` / 管道)下模型读记忆正文、编辑 MEMORY.md → 不被区外读写审批拦截(Task 4 接线 + Task 6 端到端验证)。

---

### Task 1: 记忆目录定位与索引读取

**Files:**
- Create: `src/memory/memory_dir.ts`
- Test: `src/memory/memory_dir.test.ts`

**Interfaces:**
- Produces:
  - `findGitRoot(start: string): string | null` —— 从 `start` 向上找含 `.git`(目录或文件,worktree 的 `.git` 是文件)的目录,到文件系统根仍无则 `null`。
  - `memoryDirFor(workspaceRoot: string, home?: string): string` —— `home` 默认 `os.homedir()`;返回 `path.join(home, ".dao", "projects", slug, "memory")`。
  - `ensureMemoryDir(dir: string): void` —— `mkdirSync(dir, { recursive: true })`,失败吞掉。
  - `loadMemoryIndex(dir: string, maxLines = 200): { text: string; truncated: boolean }` —— 读 `<dir>/MEMORY.md`,不存在/读失败返回 `{ text: "", truncated: false }`;超过 `maxLines` 行只取前 `maxLines` 行,`truncated: true`。截断提示行由 Task 3 的提示构建负责拼。
  - `isUnderDir(abs: string, dir: string): boolean` —— 纯字符串判断 `abs` 严格位于 `dir` 之下(不含 `dir` 本身),两边先 `path.resolve`。

- [ ] **Step 1: 写失败测试**(用 `fs.mkdtempSync` 建临时目录)
  - `memoryDirFor 在 git 子目录与根目录结果相同`:临时建 `repo/.git/`、`repo/a/b/`,`memoryDirFor(repo/a/b, home) === memoryDirFor(repo, home)`,且等于 `path.join(home, ".dao/projects", repo.replaceAll("/", "-"), "memory")`。
  - `memoryDirFor 无 git 时用 workspaceRoot`:无 `.git` 的临时目录,slug 用其自身路径。
  - `findGitRoot 识别 .git 文件(worktree)`:`.git` 为普通文件时也返回该目录。
  - `loadMemoryIndex 文件不存在返回空`:`{ text: "", truncated: false }`。
  - `loadMemoryIndex 截断`:写 205 行,`maxLines=200` → `text.split("\n").length === 200`、`truncated === true`。
  - `isUnderDir`:`("/m/x.md","/m")→true`,`("/m","/m")→false`,`("/m/../y","/m")→false`,`("/mx/a","/m")→false`。

- [ ] **Step 2: 运行确认失败** —— `npx vitest run src/memory/memory_dir.test.ts`,预期 FAIL(模块不存在)。

- [ ] **Step 3: 实现上述 5 个函数**(只依赖 `node:fs`/`node:path`/`node:os`)。

- [ ] **Step 4: 运行确认通过** —— 同上命令,预期全 PASS。

- [ ] **Step 5: 提交**
```bash
git add src/memory/memory_dir.ts src/memory/memory_dir.test.ts
git commit -m "feat(memory): 新增记忆目录定位与 MEMORY.md 索引读取"
```

---

### Task 2: 权限——记忆目录写/删免审批

**Files:**
- Create: `src/permissions/memory_dir.ts`
- Test: `src/permissions/memory_dir.test.ts`
- Modify: `src/permissions/engine.ts`(`DecideParams`、`decideBase`、`decideAsync`)
- Modify: `src/permissions/gate.ts`(构造参数、`withModeOverride`、`decide`、`decideAsync`)
- Test: `src/permissions/engine.test.ts`(追加用例)

**Interfaces:**
- Consumes: Task 1 `isUnderDir`;`toCcIdentity`(`src/permissions/identity.ts`,Edit/Write 的路径在 `value`);`parseForSecurity(cmd)`(`src/permissions/bash/ast.ts`,返回 `{kind:"simple", commands: SimpleCommand[]}`,`SimpleCommand = { argv, envVars, redirects, text }`)。
- Produces:
  - `isMemoryDirEdit(toolName: string, argsJson: string, memoryDir: string): boolean` —— Edit/Write/NotebookEdit 的目标路径 `isUnderDir` 记忆目录即 true(相对路径不算)。
  - `isMemoryDirRm(command: string, memoryDir: string): Promise<boolean>` —— 规则见下。
  - `DecideParams` 新增可选字段 `memoryDir?: string`。
  - `PermissionGate` 构造函数新增第 8 个可选参数 `getMemoryDir: () => string | undefined = () => undefined`;`withModeOverride` 原样传递它;`decide`/`decideAsync` 把 `memoryDir: this.getMemoryDir()` 放进 `DecideParams`。

`isMemoryDirRm` 判定(全部满足才 true,任何异常返回 false):
1. `parseForSecurity(command)` 结果 `kind === "simple"` 且 `commands.length === 1`;该命令 `envVars` 与 `redirects` 都为空;`argv[0] === "rm"`。
2. 其余参数里以 `-` 开头的只允许 `-f`(`--` 也不接受);至少一个路径参数。
3. 每个路径参数:不含 `*?[]{}$` 和反引号;开头 `~/` 展开成 home;必须是绝对路径;`fs.realpathSync(path)` 后 `isUnderDir(real, fs.realpathSync(memoryDir))`;目标存在且是普通文件(`lstatSync(path).isFile()` 且非符号链接)。

engine 接入点:`decideBase` 与 `decideAsync` 中,在第 5 步"ask 规则"**之后**、第 6 步"allow 规则"之前插入:`mode` 不是 `plan`、`p.memoryDir` 存在,且(`isMemoryDirEdit(...)`,或 `toolName==="Bash"` 且 `await isMemoryDirRm(...)`)→ `"allow"`。同步 `decideBase` 只做 Edit 判定(rm 判定是 async,只在 `decideAsync` 里做)。deny 规则、危险命令、敏感目标的判定顺序不变。

- [ ] **Step 1: 写失败测试**(`memory_dir.test.ts`,临时目录 `mem/` 下建 `a.md`,外面建 `out.md`,再建 `mem/link.md → ../out.md` 符号链接)
  - `rm 单文件放行`:`rm <mem>/a.md` → true;`rm -f <mem>/a.md` → true;`rm ~/...`(home 指向临时目录时)→ true。
  - `rm 拒绝`(均 false):`rm -r <mem>/a.md`、`rm -rf <mem>`、`rm <mem>`、`rm <mem>/../out.md`、`rm <mem>/link.md`、`rm <mem>/*.md`、`rm <mem>/a.md && echo`、`rm <mem>/a.md > /tmp/x`、`X=1 rm <mem>/a.md`、`rm a.md`(相对路径)、`rm <mem>/missing.md`、`rm <mem>/a.md <out>`(混一个区外)。
  - `isMemoryDirEdit`:`Write {path:<mem>/new.md}` → true;`Edit {path:<out>}` → false;`Read {path:<mem>/a.md}` → false。
- [ ] **Step 2: 写失败测试**(`engine.test.ts` 追加,`rules` 用空规则)
  - `default 模式 Write 记忆目录 → allow`;同参数不带 `memoryDir` → `ask`。
  - `default 模式 Bash rm 记忆文件 → decideAsync 返回 allow`。
  - `plan 模式 Write 记忆目录 → deny`。
  - `deny 规则 Write(<mem>/**) 仍 deny`。
- [ ] **Step 3: 运行确认失败** —— `npx vitest run src/permissions/memory_dir.test.ts src/permissions/engine.test.ts`。
- [ ] **Step 4: 实现 `src/permissions/memory_dir.ts` 并按上述接入点改 engine、gate。**
- [ ] **Step 5: 运行确认通过** —— 同上命令 PASS,再跑 `npx vitest run src/permissions` 全绿。
- [ ] **Step 6: 提交**
```bash
git add src/permissions/memory_dir.ts src/permissions/memory_dir.test.ts src/permissions/engine.ts src/permissions/gate.ts src/permissions/engine.test.ts
git commit -m "feat(permissions): 记忆目录内编辑与单文件 rm 免审批"
```

---

### Task 3: 系统提示记忆段改写

**Files:**
- Modify: `src/prompt/system_prompt.ts`(`BODY` 的 `# 记忆` 段、`BODY_EN` 的 `# Memory` 段、`SystemPromptOptions`、`buildSystemPrompt`、`buildReflectSection(En)`)
- Test: `src/prompt/system_prompt.test.ts`

**Interfaces:**
- Produces:`SystemPromptOptions` 删 `memories`、`reflectMemoryEnabled`;新增
  - `memoryDir?: string` —— 不传(`--no-memory`/`--eval`)时整个记忆段渲染为空字符串;
  - `memoryIndex?: string` —— 空串渲染为 `(暂无)` / `(none yet)`;
  - `memoryIndexTruncated?: boolean` —— true 时在索引后追加 Global Constraints 里的截断提示行。
- 模板插槽:`{memory_section}`(整段,放在原 `# 记忆` 位置,仍在 BODY 末尾区域),段内用 `{memory_dir}`、`{memory_index}`。
- `buildReflectSection(challengerOn: boolean)` / `buildReflectSectionEn(challengerOn: boolean)`:去掉 `memOn` 参数及 `[反思]` 标签分支;`{reflect_tag_example}` 插槽一并删除(恒为原 `memOn=false` 时的值)。

- [ ] **Step 1: 写失败测试**
  - `记忆段包含目录与索引`:`memoryDir:"/h/.dao/projects/-x/memory", memoryIndex:"- [A](a.md) — hook"` → 输出含 `` `/h/.dao/projects/-x/memory` `` 和 `- [A](a.md) — hook`,含 `type: user | feedback | project | reference`,含 `用 \`rm <文件绝对路径>\` 删掉对应文件`。
  - `空索引显示暂无`:`memoryIndex:""` → 含 `(暂无)`。
  - `截断提示`:`memoryIndexTruncated:true` → 含 `索引过长已截断`。
  - `无 memoryDir 不出现记忆段`:输出不含 `# 记忆\n` 与 `MEMORY.md`。
  - `旧内容已删`:输出不含 `MemoryWrite`、`MemoryRead`、`捕获经验`、`[反思]`。
  - `/skillify 建议仍在`:输出含 `/skillify`。
  - 以上中文用例各配一个 `lang:"en"` 版本(断言 `(none yet)`、`MEMORY.md`、不含 `MemoryWrite`)。
  - 删除/改写现有测试中依赖 `memories`/`reflectMemoryEnabled` 的断言。
- [ ] **Step 2: 运行确认失败** —— `npx vitest run src/prompt/system_prompt.test.ts`。
- [ ] **Step 3: 实现** —— 中文段逐字取 spec「提示词全文」;`/skillify` 那段挪到 `# 项目指令` 段之前的合适位置;英文段为对应翻译。
- [ ] **Step 4: 运行确认通过。**
- [ ] **Step 5: 提交**
```bash
git add src/prompt/system_prompt.ts src/prompt/system_prompt.test.ts
git commit -m "feat(prompt): 记忆段改为文件记忆写入/读取规则"
```

---

### Task 4: 删除旧记忆模块与专用工具,index.ts 重新接线

**Files:**
- Delete: `src/memory/` 下除 `memory_dir.ts(.test.ts)` 外全部文件;`src/tools/memory_read.ts`、`src/tools/memory_write.ts` 及其测试。
- Move: `src/memory/hash.ts` 的 `contentHash` → `src/skills/hash.ts`(连同测试改名 `src/skills/hash.test.ts`),`src/skills/convert.ts` 改 import。
- Modify: `src/index.ts`、`src/agent/agent_tools.ts`、`src/permissions/engine.ts`(AUTO_ALLOWLIST 去 `MemoryRead`)、`src/tui/app/App.tsx`(去 `MemoryWrite` 动词映射与 case)、`src/tools/ask_user.ts`(描述去 `MemoryRead`)、`src/tools/types.ts`(删 `memoryAudit` 字段;`today` 若无其他使用者一并删)、`src/commands/builtin.ts`(`/remember`)、`src/commands/commands.ts`(`/help` 文案)、`src/i18n/messages/*.ts`(对应文案)、`src/session/cache_audit.ts`(删 `"distill"` agent 类型与前缀比对诊断)。

**Interfaces:**
- Consumes: Task 1 全部函数;Task 2 `PermissionGate` 第 8 参数;Task 3 `SystemPromptOptions` 新字段。

`src/index.ts` 改动要点:
- 启动记忆读路径(现 `:669-736`)整段替换为:`const memoryDir = memoryDirFor(workspaceRoot)`;`ensureMemoryDir(memoryDir)`;`noMemory` 时不读索引、`buildSystemPrompt` 不传 `memoryDir`;否则 `loadMemoryIndex(memoryDir)` 结果传 `memoryIndex`/`memoryIndexTruncated`。
- `new PermissionGate(...)`(现 `:1038`)追加第 8 参数 `() => (noMemory ? undefined : memoryDir)`。
- `ctx.approveExternalRead`(现 `:1398`)与 `ctx.approveExternalWrite`(现 `:1415`)开头各加:`!noMemory && isUnderDir(abs, memoryDir)` → `return true`(先 `path.resolve`)。
- `/memory`(现 `:2098`):输出 `记忆目录:<memoryDir>` 加 `MEMORY.md` 全文(不存在显示"(暂无)");删 `delete/rm/forget` 子命令。
- `/audit`:有效项去掉 `memory`(以及 Task 5 删掉的 `reflect`);删 `memory-trace.jsonl` 读取、`createMemoryAuditSink`、`ctx.memoryAudit` 赋值。
- 删除所有 `migrateLegacy/gcMemories/maybeConsolidate/loadAllMemories/validateMemory/buildMemorySection/...` import 与调用、`memoryWriteTool/memoryReadTool` 注册。

`/remember` 新 `buildPrompt`:非空参数 → `记住:${a.trim()}`;描述改为 `记一条跨会话记忆`。

- [ ] **Step 1: 执行删除与移动**,改 `src/skills/convert.ts` import。
- [ ] **Step 2: 按上述要点改 `src/index.ts` 及其余文件。**
- [ ] **Step 3: 修现有测试**:删除只测已删模块的用例;`builtin` 测试断言 `/remember foo` 生成 `记住:foo`。
- [ ] **Step 4: 编译通过** —— `npx tsc --noEmit -p tsconfig.json`,预期 0 错误。
- [ ] **Step 5: 全量测试** —— `npm test`,预期全绿。
- [ ] **Step 6: 残留扫描** —— `grep -rnE "MemoryWrite|MemoryRead|memoryAudit|migrateLegacy|gcMemories|consolidate|distill" src` 预期无输出(`"distill"` 若仍有与记忆无关的合法使用,逐条确认后保留并在提交说明里列出)。
- [ ] **Step 7: 提交**
```bash
git add -A src
git commit -m "refactor(memory): 删除旧记忆八道机制与 MemoryRead/MemoryWrite,接入文件记忆"
```

---

### Task 5: 删除统一反思器、子代理 agent memory、旧评测与脚本

**Files:**
- Delete: `src/agent/unified_reflect.ts`、`src/agent/reflect_result.ts`、`src/agent/reflect_persist.ts`、`src/agent/reflect_cadence.ts`、`src/agent/agent_memory.ts` 及各自测试;`evals/memory/`、`evals/reflect/`、`scripts/verify-memory.ts`、`scripts/verify-reflect.ts`、`scripts/debug-distill.ts`、`scripts/accept-memory.sh`。
- Modify: `src/index.ts`(删回合末统一反思回调 `:1595-1680` 附近、`--reflect-memory` 参数解析与 flags 集合里的该项、`reflectMemoryEnabled` 传参、`/audit reflect`);`src/agent/runAgent.ts`(删 `loadAgentMemoryPrompt` 调用、"记忆 agent 强制找回工具"逻辑);`src/agent/agent_defs.ts`(删 memory scope 字段及其解析);`package.json`(删 `typecheck:eval`、`verify:mem`、`accept:mem`、`debug:distill` 及其他指向已删文件的 scripts);CI 配置若引用 `typecheck:eval` 同步删除。
- 保留不动:`reflect_prompts.ts`、`turn_health.ts`、`loop.ts` 的 `deps.reflect`(挑战者/重聚焦器)、`--reflect-challenger`。

- [ ] **Step 1: 执行删除与修改。**
- [ ] **Step 2: 编译** —— `npx tsc --noEmit -p tsconfig.json` 0 错误;`grep -rn "evals/memory\|evals/reflect\|verify-memory\|verify-reflect\|debug-distill\|accept-memory" package.json .github scripts evals` 无输出。
- [ ] **Step 3: 全量测试** —— `npm test` 全绿;`grep -rnE "unified_reflect|reflect_persist|reflect_cadence|agent_memory|reflectMemory|reflect-memory" src` 无输出。
- [ ] **Step 4: 提交**
```bash
git add -A src evals scripts package.json .github
git commit -m "refactor: 删除统一反思器、子代理 agent memory 与旧记忆评测脚本"
```

---

### Task 6: 清理本机旧数据 + 端到端验证

**Files:** 无代码改动(如验证发现问题,回到对应 Task 修)。

- [ ] **Step 1: 删除本机旧记忆**(用户已授权):`rm -rf ~/.dao/memory ~/.dao/knowledge <本仓库>/.dao/memory`;`find ~/.dao <本仓库>/.dao -path '*agents/memory' -type d` 列出后逐个删除。
- [ ] **Step 2: 构建** —— `npm run build` 成功。
- [ ] **Step 3: 写入验证(default 模式,交互)** —— 在本仓库启动构建产物,说"记住:我偏好用 pnpm";预期:无审批弹窗,`~/.dao/projects/-Users-huaruoxu-ClaudeProject-dao-code/memory/` 下出现一条带 frontmatter 的 md,`MEMORY.md` 多一行指针。
- [ ] **Step 4: 读取验证** —— 新开会话问"我偏好用什么包管理器";预期答 pnpm,且读正文的 Read 无审批弹窗。在仓库子目录 `src/` 启动重复一次,预期同样能答出。
- [ ] **Step 5: 删除验证** —— 说"忘掉包管理器偏好";预期模型用 `rm <绝对路径>` 删文件、无审批弹窗,并删掉 MEMORY.md 那一行。
- [ ] **Step 6: headless 验证** —— `dao --goal "读一下记忆索引里有几条记忆,把数量写进 /tmp/memcount.txt"`(先手写一条记忆),预期不因区外读被拒。
- [ ] **Step 7: 汇报** —— 把 Step 3–6 的实际输出(文件内容、有无弹窗)贴给用户。
