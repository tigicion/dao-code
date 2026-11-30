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
| `src/skills/install.ts` | `dao skill add` / `SkillInstall` 工具的安装逻辑 |
| `src/skills/skill_audit.ts` | 加载审计:每轮记录模型加载了哪个技能 |
| `src/tools/skill.ts` | `Skill` 工具 |

## 存放与覆盖

来源:内置、用户级 `~/.dao/skills/`、项目级 `.dao/skills/`(`<name>.md` 或 `<name>/SKILL.md`)、插件 `skills/`(带插件名命名空间,调用名 `插件名:slug`)。同名时后加载的覆盖先加载的,同一物理文件按 realpath 去重;同名磁盘技能覆盖内置。

## frontmatter

支持 `name`、`description`、`when_to_use`、`disable-model-invocation`(只允许手动调)、`user-invocable: false`(只允许模型调)。值两端引号会去掉,支持 `>` / `|` 块标量和缩进续行。不是完整 YAML:列表、嵌套对象按原样当字符串。

## 开关

禁用集按名字记,同名的内置与磁盘技能共用一个开关。想恢复被覆盖的内置技能,删掉装的那个目录。`/skills off|on <名>`、`/skills <bundled|installed|all> off|on`,重启生效。

## 内置技能

`simplify`、`debug`、`make-plan`、`verify`、`code-review`、`deep-research`、`fewer-permission-prompts`、`run-skill-generator`。默认开启、可自动触发;`--eval` 不关内置,只有 `--no-skills` 才关。

## 会话中途新增

只有一条路:`SkillInstall` 装完后把新技能追加进当前会话(尾部 system 消息,不动已缓存前缀)。其余新增技能需重启。

## 审计

`<sessionDir>/skill-trace.jsonl` 记每轮加载了哪个技能,`DAO_SKILL_AUDIT=0` 关闭。只记"加载了什么",不判断"该加载没加载"。
