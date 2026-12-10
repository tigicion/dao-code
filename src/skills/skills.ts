import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";

// 开箱即用 Skill(参考):markdown(frontmatter name/description + 正文指令)。
// 渐进式披露:启动只把 name+description 列进上下文,模型用 skill 工具按需加载正文。
// 来源:.dao/skills/<name>.md 或 .dao/skills/<name>/SKILL.md(+ 用户 ~/.dao/skills/)。

export interface Skill {
  name: string;
  description: string;
  whenToUse?: string; // frontmatter when_to_use:触发条件(决定何时该加载此技能),对触发至关重要
  slug?: string; // 目录/文件名(供模型用直觉短名调用,不必照抄 Title Case 的 name)
  namespace?: string; // 来源命名空间(插件名);用于 plugin:slug 调用与防撞。本地/项目/内置无前缀
  // 触发旋钮(统一,默认都开;省略=undefined=按默认开处理,第三方一般不写)。
  modelInvokable?: boolean; // false ← frontmatter disable-model-invocation:true(模型不自动触发,只 /手动调)
  userInvocable?: boolean;  // false ← frontmatter user-invocable:false(不暴露 /手动调,只模型自动)
  body: string;
  dir: string; // 该 skill 所在目录(供正文引用同目录资源)
  file?: string; // 该 skill 的 SKILL.md 物理路径(realpath 去重用)
}

// 去掉值两端的成对引号(YAML 标量常带 " 或 ')。
const unquote = (v: string) => (/^(["']).*\1$/s.test(v) ? v.slice(1, -1) : v);

// 极简 frontmatter 读取:顶层 `key: value`;支持 `>`/`|` 块标量(含 -/+ 后缀)与缩进续行的普通多行标量。
// 不做完整 YAML(列表、嵌套对象等按原样当字符串)。
function readFrontmatter(src: string): [string, string][] {
  const out: [string, string][] = [];
  const lines = src.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (/^\s/.test(line)) continue; // 孤立的缩进行(上一键已消费的续行之外)忽略
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    let v = line.slice(i + 1).trim();
    const cont: string[] = [];
    while (li + 1 < lines.length && (/^\s+\S/.test(lines[li + 1]!) || (lines[li + 1]!.trim() === "" && /^\s/.test(lines[li + 2] ?? "")))) {
      cont.push(lines[++li]!.trim());
    }
    const block = v.match(/^([|>])[-+]?$/);
    if (block) v = cont.join(block[1] === "|" ? "\n" : " ").trim();
    else if (cont.length) v = [v, ...cont].filter(Boolean).join(" ");
    out.push([k, unquote(v)]);
  }
  return out;
}

function parse(fallbackName: string, dir: string, raw: string): Skill | null {
  let body = raw;
  let name = fallbackName;
  let description = "";
  let whenToUse = "";
  let modelInvokable: boolean | undefined;
  let userInvocable: boolean | undefined;
  const truthy = (v: string) => /^(true|yes|1|on)$/i.test(v.trim());
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (m) {
    for (const [k, v] of readFrontmatter(m[1]!)) {
      if (k === "name") name = v || name;
      else if (k === "description") description = v;
      else if (k === "when_to_use" || k === "when to use" || k === "whentouse") whenToUse = v;
      // 触发旋钮(统一):只在显式写出时记录,否则留 undefined(按默认"都开"处理)。
      else if (k === "disable-model-invocation" || k === "disable_model_invocation") { if (truthy(v)) modelInvokable = false; }
      else if (k === "user-invocable" || k === "user_invocable") { if (!truthy(v)) userInvocable = false; }
    }
    body = (m[2] ?? "").trim();
  } else {
    body = raw.trim();
  }
  if (!body) return null;
  return {
    name,
    description,
    ...(whenToUse ? { whenToUse } : {}),
    ...(modelInvokable === false ? { modelInvokable } : {}),
    ...(userInvocable === false ? { userInvocable } : {}),
    slug: fallbackName,
    body,
    dir,
  };
}

// 调用名:插件技能 = 插件名:slug,其余 = slug(无 slug 时用 name)。目录、/补全、查找都用这一个。
export function callName(s: Pick<Skill, "name" | "slug" | "namespace">): string {
  return `${s.namespace ? s.namespace + ":" : ""}${s.slug ?? s.name}`;
}

// 按名找技能(模型 Skill 工具与用户 /技能名 共用)。容错顺序:调用名 → name(大小写不敏感)→ 裸 slug
// → 带外来前缀(如 superpowers:x)但技能不是按插件装的,去前缀按 slug。user=true 时排除 user-invocable:false。
export function findSkill<T extends Pick<Skill, "name" | "slug" | "namespace" | "userInvocable">>(
  skills: T[], name: string, opts: { user?: boolean } = {},
): T | undefined {
  const pool = opts.user ? skills.filter((s) => s.userInvocable !== false) : skills;
  const want = name.trim().toLowerCase();
  const bare = want.slice(want.lastIndexOf(":") + 1);
  return pool.find((s) => callName(s).toLowerCase() === want) ??
    pool.find((s) => s.name.toLowerCase() === want) ??
    pool.find((s) => s.slug?.toLowerCase() === want) ??
    (want.includes(":") ? pool.find((s) => s.slug?.toLowerCase() === bare) : undefined);
}

// 斜杠补全:输入 "/xx" 匹配调用名前缀,或去掉插件前缀后的短名前缀(/brainst → superpowers:brainstorming)。
export function slashMatches(slug: string, input: string): boolean {
  const q = input.replace(/^\//, "").toLowerCase();
  const s = slug.toLowerCase();
  return s.startsWith(q) || s.slice(s.indexOf(":") + 1).startsWith(q);
}

// 正文在调用时现读:技能文件会话中途被改过,用最新内容;文件没了或读不出正文时退回启动时缓存的 body。内置技能无文件,直接用 body。
export function readSkillBody(s: Pick<Skill, "body" | "file" | "slug" | "name" | "dir">): string {
  if (!s.file) return s.body;
  try {
    return parse(s.slug ?? s.name, s.dir, readFileSync(s.file, "utf8"))?.body ?? s.body;
  } catch {
    return s.body;
  }
}

// 用户 /技能名 [参数] 手动调用时要跑的 prompt:正文 + 参数(与 Skill 工具的 args 同一写法)。
export function userSkillPrompt(s: Pick<Skill, "body" | "file" | "slug" | "name" | "dir">, args: string): string {
  const body = readSkillBody(s);
  const a = args.trim();
  return a ? `${body}\n\n(用户参数:${a})` : body;
}

async function loadFrom(baseDir: string): Promise<Skill[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      // <name>/SKILL.md
      const file = path.join(baseDir, e.name, "SKILL.md");
      const raw = await fs.readFile(file, "utf8").catch(() => "");
      if (raw) {
        const s = parse(e.name, path.join(baseDir, e.name), raw);
        if (s) out.push({ ...s, file });
      }
    } else if (e.name.endsWith(".md")) {
      const mdFile = path.join(baseDir, e.name);
      const raw = await fs.readFile(mdFile, "utf8").catch(() => "");
      const s = parse(e.name.slice(0, -3), baseDir, raw);
      if (s) out.push({ ...s, file: mdFile });
    }
  }
  return out;
}

// 把技能列表格式化成 catalog 行(- name(调用名):描述 何时用):启动常驻 skillsSection 与"新装后追加"共用同一框法。
// 只列可被模型自动触发的(modelInvokable !== false);每条 220 字预算防多技能撑大常驻 prompt。
export function skillCatalogLines(
  skills: Pick<Skill, "name" | "description" | "whenToUse" | "slug" | "namespace" | "modelInvokable">[],
): string {
  return skills
    .filter((s) => s.modelInvokable !== false)
    .map((s) => {
      const trig = s.whenToUse ? ` 何时用:${s.whenToUse}` : "";
      const cn = callName(s);
      const call = cn.toLowerCase() !== s.name.toLowerCase() ? `(调用名 ${cn})` : "";
      return `- ${s.name}${call}:${`${s.description}${trig}`.slice(0, 220)}`;
    })
    .join("\n");
}

// 系统提示里的"可用 skill"小节:一句说明 + 目录行。没有可自动触发的技能时为空串。
export function skillsSection(skills: Parameters<typeof skillCatalogLines>[0], lang: "zh" | "en" = "zh"): string {
  const lines = skillCatalogLines(skills);
  if (!lines) return "";
  // 目录标题是唯一一处强调"匹配就先加载"的地方(Skill 工具描述与加载后约束只做说明)。
  // 评测(evals/skills-trigger.mjs)显示:把这段弱化成一句"匹配就加载",debug 类触发率从 6/6 掉到 4/7 和 2/4。
  const header = lang === "en"
    ? `\n\n# Available Skills — scan this table before starting any task\n` +
      `[MANDATORY] If a skill could be relevant to the current task (especially those whose description says "before…" or "must use"), ` +
      `you MUST load it with the Skill tool and follow it before taking any other action or response — including before asking clarifying questions. ` +
      `Don't skip it by "just doing it directly", and don't mention a skill without loading it.\n` +
      `After loading, the skill body is a mandatory workflow (including steps like "present options / get confirmation / phase work"), not a reference; it yields only to the user's current explicit instruction and safety/evidence.\n`
    : `\n\n# 可用 skill —— 开始任何任务前先扫这张表\n` +
      `【强制要求】只要某个 skill 可能与当前任务相关(哪怕只有一点可能,尤其其"何时用"写明"在…之前/必须用"的——` +
      `这类标了【触发时机】的,匹配上就该先加载),就【必须先用 skill 工具加载它、照它做,再做其它任何回应或动作】——` +
      `包括在澄清提问之前。别凭感觉直接上手而跳过它,也别只提技能名却不调用。\n` +
      `加载后,skill 正文是【必须照做的流程】(含其中"给用户选项/确认/分阶段"的步骤),不是参考——优先级高于你的默认习惯,仅让位于用户当前明确指令与安全/证据。\n`;
  // 装第三方技能:由用户审批的 Bash 跑安装命令,原样复制;不要逐个抓网页手抄(会丢细节、引入转写错误)。
  const install = lang === "en"
    ? `\nTo install a third-party skill set, run \`dao skill add <git-url|path> [--project]\` via Bash (copies it verbatim; available from the next message). Don't fetch and hand-copy skills.`
    : `\n装第三方技能:用 Bash 跑 \`dao skill add <git地址|本地路径> [--project]\`(原样复制,下一条消息起可用),不要逐个抓网页手抄。`;
  return header + lines + install;
}

// 从若干目录加载技能;同名时【后传入的目录覆盖先传入的】(按优先级低→高传)。
// realpath 去重(统一):同一物理文件经多路径/符号链接被加载多次时,只保留最高优先级那次。
export async function loadSkills(...dirs: string[]): Promise<Skill[]> {
  const loaded = await Promise.all(dirs.map(loadFrom));
  const byRealpath = new Map<string, Skill>(); // 物理文件去重(低→高,后者覆盖)
  for (const list of loaded) {
    for (const s of list) {
      let key = s.file ?? `${s.dir}/${s.slug}`;
      if (s.file) { try { key = await fs.realpath(s.file); } catch { /* 文件没了用原路径 */ } }
      byRealpath.set(key, s);
    }
  }
  const byName = new Map<string, Skill>();
  for (const s of byRealpath.values()) byName.set(s.name, s);
  return [...byName.values()];
}
