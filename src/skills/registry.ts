import { readFileSync, writeFileSync } from "node:fs";
import type { Skill } from "./skills.js";
import type { BundledSkill } from "./bundled.js";

// 技能开关:内置 + 磁盘(用户/项目/插件)技能的启用状态,持久化到禁用集文件(~/.dao/skills-disabled.json)。
// /skills 文本命令、TUI 选择器、启动时组装可用列表、/context 统计都走这一处。
// 同名磁盘技能覆盖内置;禁用集按名字记,同名的内置与磁盘共用一个开关。开关即时生效(见 syncSkills)。

export type SkillScope = "bundled" | "installed" | "all";
export interface SkillRow { name: string; on: boolean; source: string; detail: string; tokens: number }

const tokensOf = (s: { name: string; description: string }) => Math.max(1, Math.round((s.name.length + s.description.length) / 2));
const invMark = (s: { modelInvokable?: boolean; userInvocable?: boolean }) =>
  s.modelInvokable === false ? "·仅手动" : s.userInvocable === false ? "·仅自动" : "";

export function createSkillSwitches(opts: {
  bundled: BundledSkill[];
  disk: Skill[];
  disabledPath: string;
  sourceOf: (s: Skill) => string; // 磁盘技能来源标签(用户/项目/插件)
}) {
  const { bundled, disabledPath, sourceOf } = opts;
  const disk = [...opts.disk];
  const disabled = new Set<string>((() => {
    try { const v = JSON.parse(readFileSync(disabledPath, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; }
  })());
  const diskByName = new Map(disk.map((s) => [s.name, s]));
  const persist = () => { try { writeFileSync(disabledPath, JSON.stringify([...disabled])); } catch { /* 落盘失败不致命 */ } };
  const bundledNames = bundled.map((b) => b.name);
  const diskNames = () => disk.map((s) => s.name);

  const toSkill = (b: BundledSkill): Skill => ({
    name: b.name, description: b.description, body: b.body, dir: "", slug: b.name,
    ...(b.modelInvokable === false ? { modelInvokable: false } : {}),
    ...(b.userInvocable === false ? { userInvocable: false } : {}),
  });

  const active = (): Skill[] => [
    ...bundled.filter((b) => !diskByName.has(b.name) && !disabled.has(b.name)).map(toSkill),
    ...disk.filter((s) => !disabled.has(s.name)),
  ];

  const rows = (): SkillRow[] => [
    ...bundled.map((b) => {
      const over = diskByName.get(b.name);
      return { name: b.name, on: !over && !disabled.has(b.name), source: (over ? `内置·被${sourceOf(over)}覆盖` : "内置") + invMark(b), detail: b.description, tokens: tokensOf(b) };
    }),
    ...disk.map((s) => ({ name: s.name, on: !disabled.has(s.name), source: sourceOf(s) + invMark(s), detail: s.description, tokens: tokensOf(s) })),
  ];

  const set = (name: string, on: boolean) => { if (on) disabled.delete(name); else disabled.add(name); persist(); };
  const batch = (scope: SkillScope, on: boolean) => {
    const names = scope === "bundled" ? bundledNames : scope === "installed" ? diskNames() : [...bundledNames, ...diskNames()];
    for (const n of names) { if (on) disabled.delete(n); else disabled.add(n); }
    persist();
    return names.length;
  };
  const isKnown = (name: string) => bundledNames.includes(name) || diskByName.has(name);

  const formatList = (): string => {
    const all = rows();
    const bundledOn = all.slice(0, bundled.length).filter((r) => r.on).length;
    const diskOn = all.slice(bundled.length).filter((r) => r.on).length;
    const lines = all.map((r) => `${r.source.includes("覆盖") ? "▷ 覆 " : r.on ? "● on " : "○ off"}  ${r.name}  ·  ${r.source}  ·  ~${r.tokens} tok  ·  ${r.detail.slice(0, 48)}`);
    const head = `技能(内置 ${bundledOn}/${bundled.length} 开 · 第三方 ${diskOn}/${disk.length} 开;on 的描述常驻上下文、模型按需加载正文)`;
    const foot = `/skills off|on <名> 开关单个(内置也可关);/skills <bundled|installed|all> off|on 批量(内置/第三方/全部)`;
    return `${head}\n${lines.join("\n")}\n${foot}`;
  };

  // 每轮重扫磁盘后整体替换:会话中途新增/删除/改名的技能随之进出开关(禁用集按名字记,不受影响)。
  const replaceDisk = (list: Skill[]) => {
    disk.splice(0, disk.length, ...list);
    diskByName.clear();
    for (const s of disk) diskByName.set(s.name, s);
  };

  return { active, rows, set, batch, isKnown, formatList, replaceDisk, isDisabled: (name: string) => disabled.has(name) };
}
export type SkillSwitches = ReturnType<typeof createSkillSwitches>;

// 把当前会话技能列表 current 就地同步成 want(保持同引用,ctx.skills 指向它),返回增删项。
// 按 name+dir 识别同一技能:内置(dir 为空)被同名磁盘技能覆盖/恢复时会算一删一增。
export function syncSkills(current: Skill[], want: Skill[]): { added: Skill[]; removed: Skill[] } {
  const key = (s: Skill) => `${s.name}\0${s.dir}`;
  const wantKeys = new Set(want.map(key));
  const removed = current.filter((s) => !wantKeys.has(key(s)));
  const kept = current.filter((s) => wantKeys.has(key(s)));
  const haveKeys = new Set(kept.map(key));
  const added = want.filter((s) => !haveKeys.has(key(s)));
  current.splice(0, current.length, ...kept, ...added);
  return { added, removed };
}
