# 技能(Skills)

> 最后核对:2026-11-30

## 一句话定位

渐进式披露两层结构:启动只把 `name + description + 何时用` 压进系统提示词常驻目录(第一层),正文由模型按需通过 `Skill` 工具加载(第二层)。用户也可以 `/技能名 [参数]` 手动调用。

## 文件

| 文件 | 职责 |
|---|---|
| `src/skills/skills.ts` | 解析 frontmatter、从目录加载、`callName`(调用名)、`findSkill`(模型与用户共用的查找)、`slashMatches`(斜杠补全)、`userSkillPrompt`、`skillCatalogLines`(常驻目录行) |
| `src/skills/registry.ts` | 开关:内置 + 磁盘技能的启用状态,持久化到 `~/.dao/skills-disabled.json`;`/skills` 文本命令、TUI 选择器、启动组装、`/context` 统计都走这里 |
| `src/skills/bundled.ts` | 内置技能(正文写在源码里) |
| `src/skills/install.ts` | `dao skill add` 的安装逻辑(模型经 Bash 调用,不单设工具) |
| `src/skills/skill_audit.ts` | 加载审计:每轮记录模型加载了哪个技能 |
| `src/tools/skill.ts` | `Skill` 工具 |

## 存放与覆盖

来源:内置、用户级 `~/.dao/skills/`、项目级 `.dao/skills/`(`<name>.md` 或 `<name>/SKILL.md`)、插件 `skills/`(带插件名命名空间,调用名 `插件名:slug`)。同名时后加载的覆盖先加载的,同一物理文件按 realpath 去重;同名磁盘技能覆盖内置。

## frontmatter

支持 `name`、`description`、`when_to_use`、`disable-model-invocation`(只允许手动调)、`user-invocable: false`(只允许模型调)。值两端引号会去掉,支持 `>` / `|` 块标量和缩进续行。不是完整 YAML:列表、嵌套对象按原样当字符串。

## 开关

禁用集按名字记,同名的内置与磁盘技能共用一个开关。想恢复被覆盖的内置技能,删掉装的那个目录。`/skills off|on <名>`、`/skills <bundled|installed|all> off|on` 即时生效:`syncSkills` 就地更新会话技能列表,并追加一条尾部 system 消息告诉模型新增/停用了哪些(系统提示里的常驻目录不动,保住缓存前缀)。

## 内置技能

`simplify`、`debug`、`make-plan`、`verify`(含原 code-review 的自审清单)、`deep-research` 默认开启、可自动触发;`fewer-permission-prompts`、`run-skill-generator` 只在用户明确要求时用,`modelInvokable: false`,不进常驻目录,用 `/名字` 手动调。`--eval` 不关内置,只有 `--no-skills` 才关。

## 提示词

"匹配就先加载"只在系统提示的技能目录标题里强调一次(`skillsSection`);`Skill` 工具描述只做说明,加载后正文末尾附一句约束(照做、确认步骤用 AskUserQuestion 真问、不因技能换模型或事事派子代理)。

目录标题的强措辞是评测证实过必要的:弱化成一句"匹配就加载"后,debug 类提示触发率从 6/6 掉到 4/7、2/4;恢复后 4/4。改这段前先跑 `ONLY=bug,chat,explain,tiny-edit node evals/skills-trigger.mjs --runs 4` 对比。

## 会话中途变化

每条用户消息前重扫技能目录(用户、项目、已装插件的 `skills/`),`replaceDisk` 整体替换后走同一个 `syncSkills`:新增、删除、改名的技能各追加一条尾部 system 消息,系统提示不动、缓存前缀不受影响。只改描述不通知,重启后同步。正文不缓存:`Skill` 工具与 `/技能名` 每次调用都经 `readSkillBody` 现读文件,文件没了退回启动时的内容。因此 `dao skill add`、`/skillify`、手写 SKILL.md 都从下一条消息起生效。新装插件(`dao plugin add`)仍需重启。

模型不能自行安装技能:没有安装工具,装第三方技能要经 Bash 跑 `dao skill add`,走正常审批。

## 审计

`<sessionDir>/skill-trace.jsonl` 记每轮加载了哪个技能,`DAO_SKILL_AUDIT=0` 关闭。只记"加载了什么",不判断"该加载没加载"。
