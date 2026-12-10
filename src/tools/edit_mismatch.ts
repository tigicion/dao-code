// old_string 精确匹配失败时的兜底诊断:Edit 按字节精确比对,模型"凭记忆"复述代码里的
// 标点时常把全角/半角、直弯引号、连字符家族(-/－/—/–/−)、不换行空格等写岔,肉眼看着一样但一个
// 字符不同就整段找不到——而报错只说"未找到",模型没法知道是内容错了还是标点写岔了,容易放弃 Edit
// 转去写更能容忍这种偏差的东西(如 shell/python 脚本),反而绕开了权限审批的快速路径。
// 这里在精确匹配失败后,放宽这类形近字符再匹配一次:命中就说明问题出在标点/空白,把具体是
// 哪一个字符、文件里实际是什么标出来,而不是让调用方瞎猜。

// 形近字符组:每组内的字符视觉相似、常被互相写错;组内首个视为"随便举例",不表示谁是权威写法。
const LOOKALIKE_GROUPS: readonly (readonly string[])[] = [
  ["-", "－", "—", "–", "−"],
  ['"', "“", "”"],
  ["'", "‘", "’"],
  [",", "，", "、"],
  [".", "。"],
  [":", "："],
  [";", "；"],
  ["(", "（"],
  [")", "）"],
  [" ", " ", "　"],
];

const LOOKALIKE_CLASS = new Map<string, string>(); // 单字符 -> 覆盖整组的正则字符类(已转义)
for (const group of LOOKALIKE_GROUPS) {
  const cls = `[${group.map((c) => c.replace(/[\]\\^-]/g, "\\$&")).join("")}]`;
  for (const c of group) LOOKALIKE_CLASS.set(c, cls);
}

const RE_SPECIAL = /[.*+?^${}()|[\]\\]/g;

// old_string 太长时构造/匹配的收益不大,直接跳过诊断(仍然只是"锦上添花",不影响主流程正确性)。
const MAX_DIAGNOSE_LEN = 5000;

// 把 old_string 编译成"容忍形近标点差异"的正则:普通字符照常转义,形近组内的字符替换成整组的
// 字符类。只用于失败后的诊断,绝不用于真正的匹配放行——放行仍然要求字节级精确匹配。
function buildLookalikePattern(oldString: string): RegExp | null {
  if (oldString.length === 0 || oldString.length > MAX_DIAGNOSE_LEN) return null;
  let pattern = "";
  for (const ch of oldString) pattern += LOOKALIKE_CLASS.get(ch) ?? ch.replace(RE_SPECIAL, "\\$&");
  try { return new RegExp(pattern); } catch { return null; }
}

// 返回 null = 没找到"形近但不完全相同"的诊断线索(调用方按普通"未找到"处理)。
export function findActualString(fileContent: string, searchString: string): string | null {
  if (!searchString) return null;
  if (fileContent.includes(searchString)) return searchString;
  const re = buildLookalikePattern(searchString);
  if (!re) return null;
  const m = re.exec(fileContent);
  if (!m) return null;
  return m[0]!;
}

export function diagnoseMismatch(raw: string, oldString: string): string | null {
  const re = buildLookalikePattern(oldString);
  if (!re) return null;
  const m = re.exec(raw);
  if (!m) return null;
  const found = m[0]!;
  for (let i = 0; i < oldString.length; i++) {
    if (oldString[i] !== found[i]) {
      const want = oldString[i]!;
      const have = found[i]!;
      const hex = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
      return `old_string 第 ${i + 1} 个字符是"${want}"(${hex(want)}),文件里对应位置实际是"${have}"(${hex(have)})——` +
        `像是全角/半角标点、直弯引号或连字符写法不同,不是内容本身有出入。请从 Read 的原始输出里逐字符复制该处文本,不要凭记忆改写标点。`;
    }
  }
  return null; // 理论上不会到这:能匹配上又逐字符相同就该是精确匹配,矛盾;稳妥兜底不报诊断
}

// 精确、形近都匹配不上(多半是模型凭记忆把内容本身写错了):在文件里找和 old_string 最相似的位置,
// 回带行号的原文片段,让模型照着改正一次到位,不用再 Read(参考 hermes/aider 的 "Did you mean")。
// 锚点取 old_string 里最长的一行(比首行更有区分度,避开 `}`、`</if>` 这类到处都是的行)。
const MAX_SCAN_BYTES = 2_000_000;
const MAX_REGION_LINES = 40;

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const b = s.slice(i, i + 2);
    m.set(b, (m.get(b) ?? 0) + 1);
  }
  return m;
}

// Dice 系数(字符二元组):0~1,对单个字符的增删改不敏感,够用且便宜。
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const B = bigrams(b);
  let inter = 0;
  for (const [k, v] of bigrams(a)) inter += Math.min(v, B.get(k) ?? 0);
  return (2 * inter) / (a.length + b.length - 2);
}

export function closestRegions(raw: string, oldString: string, maxResults = 2): string | null {
  if (raw.length > MAX_SCAN_BYTES) return null;
  const oldLines = oldString.split("\n");
  let anchorIdx = -1;
  for (let i = 0; i < oldLines.length; i++) {
    if (oldLines[i]!.trim().length > (anchorIdx < 0 ? 0 : oldLines[anchorIdx]!.trim().length)) anchorIdx = i;
  }
  if (anchorIdx < 0) return null;
  const anchor = oldLines[anchorIdx]!.trim();
  const lines = raw.split("\n");
  // 锚点行粗筛候选位置,再按整块(old_string 逐行对齐)平均相似度精排——锚点行本身可能正是写错的那行。
  const hits = lines
    .map((l, i) => [similarity(anchor, l.trim()), i] as const)
    .filter(([s]) => s >= 0.5)
    .map(([, i]) => {
      const w = i - anchorIdx;
      const sum = oldLines.reduce((acc, ol, j) => acc + similarity(ol.trim(), (lines[w + j] ?? "").trim()), 0);
      return [sum / oldLines.length, i] as const;
    })
    .sort((a, b) => b[0] - a[0]);
  const floor = (hits[0]?.[0] ?? 0) - 0.1; // 只附和最佳候选差不多像的,明显更差的是噪音
  const regions: string[] = [];
  const taken: [number, number][] = [];
  for (const [score, i] of hits) {
    if (score < floor) break;
    const start = Math.max(0, i - anchorIdx - 1);
    const end = Math.min(lines.length, start + Math.min(oldLines.length + 2, MAX_REGION_LINES));
    if (taken.some(([s, e]) => start < e && s < end)) continue; // 和已选片段重叠
    taken.push([start, end]);
    regions.push(lines.slice(start, end).map((l, j) => `${String(start + j + 1).padStart(5)}| ${l}`).join("\n"));
    if (regions.length >= maxResults) break;
  }
  if (regions.length === 0) return null;
  return `文件里最接近的原文如下(行号| 内容,复制时去掉行号前缀),old_string 请照它逐字写:\n${regions.join("\n  ---\n")}`;
}
