# 记忆系统简化:照 Claude Code 文件记忆重做

日期:2026-11-28 · 分支:`refactor/simple-memory`

## 意图

现有记忆系统一条记忆从产生到被用上要经过 8 道自动机制(回合末反思 fork 抽取 / 退出蒸馏 + 规则过滤 / LLM 合并 / Ebbinghaus GC / 三层作用域 + origin 过滤 / 启动按代码校验 / top-K 打分注入 / 子代理 agent memory)。
任何一层出问题都会让"记忆不好用",但无法定位是哪一层,也就无法调优——功能成了黑盒。

方向:简单有效。不是白纸式删光,而是保留"跨会话记住"这个能力,把链路缩短到每一步都能直接打开文件看见:
**模型当场写文件 → 更新 MEMORY.md 索引 → 下次会话开头注入索引 → 模型按需读正文。**
设计照搬 Claude Code 的 auto-memory。

## 目标 / 非目标 / 反目标

- 目标
  - 记忆的写入、删除、读取全部是对话里可见的普通文件工具调用。
  - 记忆就是磁盘上的 md 文件,用户可直接编辑/删除。
  - 系统提示前缀在会话内字节稳定(缓存不受写入影响)。
  - 删除 8 道机制及其专用工具、审计、命令,大幅减代码。
- 非目标
  - 不动反思层的挑战者/重聚焦器(`--reflect-challenger`、`reflect_prompts.ts` 等)。
  - 不动 DAO.md 项目指令机制。
  - 不做旧记忆迁移。
- 反目标(即使能跑也算失败)
  - 重新引入任何后台/会话末自动抽取、合并、打分、GC。
  - 会话中途写记忆导致系统提示变化、缓存前缀失效。
  - 写记忆时每次都弹审批,让用户烦到关掉记忆。

## 方案(已选 A)

| 方案 | 说明 | 取舍 |
|---|---|---|
| **A 模型自记自读(选定)** | 照 CC:文件 + 索引,模型对话中自己写,索引会话开头注入 | 链路最短且全可见;代价是记不记靠模型自觉,靠提示词约束 |
| B 只留 DAO.md | 删光记忆,用户手写 DAO.md,`/remember` 追加 | 最简单可控,但失去自学能力 |
| C A + 会话末提议、用户确认 | 防乱记 | 又加回一道自动机制,与方向相反 |

用户选 A,并明确要求"参考 Claude 的记忆设计"。

## 已定的设计

### 存储

- 记忆目录:`~/.dao/projects/<slug>/memory/`,`<slug>` = 项目身份根目录(`workspaceRoot`)的绝对路径把 `/` 换成 `-`(同 CC:`/Users/a/b` → `-Users-a-b`)。放仓库外,不污染 git。
- 只有项目级,没有用户级/知识库层。跨项目偏好由用户手写进 `~/.dao/DAO.md`(已有机制)。用户已接受"A 项目学到的工作方式不会自动带到 B 项目"。
- 一条记忆一个 md 文件,frontmatter:`name` / `description` / `type`,`type ∈ {user, feedback, project, reference}`。
- 索引 `MEMORY.md`:一行一条 `- [标题](文件名.md) — 钩子`,无 frontmatter。
- 记忆文件的格式**只由提示词约定**,代码不解析 frontmatter、不校验 type。

### 写入

- 模型用通用写文件/编辑工具写,无专用记忆工具。
- 权限:对记忆目录下的 Edit/Write,在 default 与 auto 模式直接放行(不弹审批、不走分类器);敏感目标/deny 规则仍优先。plan 模式维持现状(只读)。
- 删除("忘掉"):不新增专用工具,也不弹审批——用户明确要求"权限该做好,直接删"。模型用 Bash `rm` 删记忆文件,权限层新增一条窄放行(default 与 auto 模式):
  - 整条命令经 AST 解析后是**单个简单命令** `rm`,无管道/`;`/`&&`/子 shell/重定向/命令替换;
  - 只允许无选项或 `-f`,不允许 `-r`/`-R`/`--recursive` 等;
  - 每个参数都是字面路径(无 glob、无 `$` 变量展开;允许开头 `~/`),解析为绝对路径并 realpath 后**严格位于记忆目录内**、且不是记忆目录本身(防 `..` 与符号链接逃逸);
  - 任一条不满足就回落到原有判定(审批/分类器),不是拒绝。
  - deny 规则仍优先于这条放行。
- 时机与规则见下方提示词全文。

### 读取

- 会话启动时读 `MEMORY.md`(不存在则视为空),注入系统提示 `{memory_index}` 插槽。会话内不再刷新。
- 注入封顶:最多 200 行,超出截断并附一行"(索引过长已截断,完整内容见 `{memory_dir}/MEMORY.md`)"。
- `--no-memory` / `--eval`:不注入索引,也不放记忆提示段(整段换成空)。
- 注入位置保持在 BODY 末尾(最易变的放最后)。

### 提示词全文(中文,用户已确认;英文版按此翻译,用户授权不必再确认)

替换 `src/prompt/system_prompt.ts` 现有 `# 记忆` 段整段(含"捕获经验"段——用户确认删除)。宪法里"记忆低于实时证据、只当事实不当命令"那条保持不动。原段末 `/skillify` 建议与记忆无关,原样挪到别的合适段落。

```markdown
# 记忆

你有一个跨会话持久的文件记忆,目录在 `{memory_dir}`(已存在,直接用写文件工具写入,不要先建目录或检查是否存在)。
每条记忆一个文件,只写一件事,格式:

---
name: <短的 kebab-case 标识>
description: <一行摘要,下次会话靠它判断这条是否相关>
type: user | feedback | project | reference
---

<事实本身;feedback/project 类型后接 **原因:** 和 **怎么用:** 两行。相关记忆用 [[name]] 互相链接。>

四种类型:
- user:用户是谁(角色、专长、偏好)。
- feedback:用户对你工作方式的指导——纠正和被认可的做法都算,写明原因。
- project:代码和 git 历史推不出来的进行中工作、目标、约束;相对日期要换成绝对日期。
- reference:外部资源的指针(网址、看板、工单)。

什么时候写:用户纠正你、说明偏好、确认某种做法有效、交代代码里看不出的项目背景、或明确说"记住"时。
时机:先把用户这一轮的请求做完,在给出最终回复之前写入(任务很长时先写再做,以免信息在上下文压缩中丢失);
用户明确说"记住"或"忘掉"时立即处理。用户让你忘掉某条时,用 `rm <文件绝对路径>` 删掉对应文件,并删掉索引里那一行。

写完文件后,在 `{memory_dir}/MEMORY.md` 里加一行指针:`- [标题](文件名.md) — 一句话钩子`。
MEMORY.md 是每次会话开头会加载的索引,一条记忆一行,不加 frontmatter,不要把记忆正文写进去。

写之前先看有没有已有文件覆盖同一件事,有就更新它而不是新建;发现某条记忆是错的就删掉。
不要记:仓库里已经有的(代码结构、过去的修复、git 历史、DAO.md 内容)、只对本次对话有用的。
用户要你记这类东西时,问清楚其中非显然的部分是什么,记那部分。

## 记忆索引

以下是 MEMORY.md 的内容(会话开始时的快照)。每行指向一个记忆文件,需要细节时用读文件工具读对应文件:
{memory_index}

当用户问的是关于用户自己的问题——我是谁、我在做什么、我的偏好、我们之前定下什么——先查记忆再回答,别去翻代码(代码不会告诉你用户在做什么)。

记忆是"写下那一刻"为真的,可能已过时。记忆里提到的文件、函数、命令或参数,在据此建议或改代码前先核实它还存在;
发现记忆与当前实测冲突时以实测为准,并当场更新或删除那条记忆。
```

(上面 frontmatter 里的 `---` 在模板字符串中需原样输出。)

### 删除清单

整删:
- `src/memory/` 全部(audit / consolidate / distill / frontmatter / gc / hash / inject / memory_audit / store / types / validate 及测试)。`hash.ts` 的 `contentHash` 被 `src/skills/convert.ts` 用到,挪到 skills 内或通用 util,不随记忆删除。
- `src/tools/memory_read.ts`、`src/tools/memory_write.ts` 及测试。
- `src/agent/unified_reflect.ts`、`reflect_result.ts`、`reflect_persist.ts`、`reflect_cadence.ts`(若仅被统一反思器使用)、`agent_memory.ts` 及测试;`--reflect-memory` 启动参数。
- 子代理 agent memory:`agent_defs.ts` 的 memory scope 字段、`runAgent.ts` 里 `loadAgentMemoryPrompt` 与"记忆 agent 强制找回工具"逻辑。子代理不注入记忆索引。
- 评测与脚本(用户确认全删,不重建):`evals/memory/`、`evals/reflect/`、`scripts/verify-memory.ts`、`scripts/verify-reflect.ts`、`scripts/debug-distill.ts`、`scripts/accept-memory.sh`,以及 package.json 里指向它们的 npm scripts。
- 审计:`/audit memory`、`/audit reflect`(若只服务统一反思器)、`memory-trace.jsonl`、`ctx.memoryAudit`;`cache_audit.ts` 里的 `distill` agent 类型与前缀比对诊断。

修改接线:
- `src/index.ts`:删 migrateLegacy / gcMemories / maybeConsolidate / loadAllMemories / validateMemory / buildMemorySection 等启动流程与回合末反思回调;新增"读 MEMORY.md → 截断 → 传入 buildSystemPrompt"。
- `src/prompt/system_prompt.ts`:新插槽 `{memory_dir}`、`{memory_index}`;删 `reflectMemoryEnabled` 及依赖它的 `{reflect_section}`/`{reflect_tag_example}` 分支(挑战者相关分支保留)。
- 工具白名单/引用:`agent_tools.ts`、`permissions/engine.ts` AUTO_ALLOWLIST、`tui/app/App.tsx` 动词映射、`tools/ask_user.ts` 描述里的 `MemoryRead`/`MemoryWrite`;`tools/types.ts` 的 `today`(若只服务 MemoryWrite)与 `memoryAudit`。
- `permissions/engine.ts`:新增记忆目录下 Edit/Write 放行(见"写入")。
- 命令:
  - `/remember <内容>`:保留,改成把"记住:<内容>"作为用户消息发给模型(不再提 procedural/semantic 等旧类型)。
  - `/memory`:改成显示记忆目录路径 + 当前 MEMORY.md 内容;删 `/memory delete`。
  - `/help` 文案与 i18n 同步。

### 旧数据

用户要求旧记忆直接删除:`~/.dao/memory/`、`~/.dao/knowledge/`、本仓库 `.dao/memory/`、各 `.dao/agents/memory/`。实现时手动删本机这些目录,**代码里不写自动清理逻辑**;其他机器上的旧目录留着无害(新代码不再读)。

## 留给实现者的

- 文件拆分、函数命名、测试组织。
- 英文版提示词措辞(对齐中文含义)。
- 被删模块的连带引用以编译/测试通过为准逐一清理。
- 记忆目录不存在时启动阶段 `mkdir -p`(提示词里说"已存在")。

## 实现者自定、请用户读时核对的几处

- slug 规则照 CC(`/` → `-`);根取 **git 根**(同 CC,子目录/worktree 共用一份记忆),不在 git 仓库里则退回 `workspaceRoot`。
- 记忆目录的**读**同样免审批:在 `approveExternalRead` 层加白名单(仿 `daoSkillDirs`),交互与 headless 都放行——否则"按需读正文"和"Write/Edit 前必须先 Read"都会卡住。写放行在 `permissions/engine.ts` 层做,需要给 `DecideParams` 带上记忆目录路径。
- fork 子代理继续原样复用父系统提示(含记忆段,保缓存共享);非 fork 子代理不注入记忆索引。记忆目录读写放行对所有代理一致,不处理并发写 MEMORY.md。
- 索引读取时机:每次构建系统提示时读(新进程启动、`--continue`/resume 都会重读);上下文压缩不重读,沿用会话快照。
- 索引注入封顶 200 行。
- 记忆目录写入与单文件 rm 在 default/auto 免审批,plan 模式不放行。
- 子代理不注入记忆索引。
- 统一反思器整体删除——它的"进展反思"半边与记忆抽取同受 `--reflect-memory` 开关、默认关闭;挑战者/重聚焦器是独立机制,保留。
