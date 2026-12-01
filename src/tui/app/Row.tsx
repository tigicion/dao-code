import React from "react";
import { Box, Text } from "ink";
import { highlight } from "cli-highlight";
import { renderMarkdown } from "../markdown.js";
import { t } from "../../i18n/i18n.js";
import { truncateWidth } from "../width.js";
import { clampLines } from "./format.js";
import type { Paint, TranscriptItem } from "./types.js";

const TOOL_OUT_CAP = 3; // 工具结果 ⎿ 子块默认最多显示几行(ctrl+o / --verbose 全显)
const REASONING_CAP = 3; // 思考块默认最多显示几行(ctrl+o / --verbose 全显)
// 折叠态每行截到一屏宽(不软换行),保证"3 行"在屏幕上就是 3 行;6 = 缩进 + ⎿ + 余量。
const oneRow = (line: string, expanded?: boolean) => (expanded ? line : truncateWidth(line, Math.max(20, (process.stdout.columns ?? 80) - 6)));

// ctrl+o 开启时,取最近一条"可展开项"的完整内容(已打印的无法原地改,故追加显示)。
export function lastExpandableFull(items: ({ id: number; kind: "welcome" } | TranscriptItem)[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "tool" && it.output && it.output.length) return `⎿ ${it.label}\n${it.output.join("\n")}`;
    if (it.kind === "reasoning") return `${t("ui.reasoning.label")}\n${it.text}`;
    if (it.kind === "diff") {
      const body = it.rows?.length ? it.rows.join("\n") : [...it.removed.map((l) => "- " + l), ...it.added.map((l) => "+ " + l)].join("\n");
      return `● ${t("ui.row.edit")} ${it.path}\n${body}`;
    }
  }
  return null;
}

const TODO_ICON = { pending: "☐", in_progress: "▶", completed: "☑" } as const;
const hl = (line: string, lang: string): string => {
  if (!lang) return line;
  try { return highlight(line, { language: lang, ignoreIllegals: true }); } catch { return line; }
};

export function Row({ item, c, expanded }: { item: TranscriptItem; c: Paint; expanded?: boolean }) {
  if (item.kind === "user") {
    // 整行贯通底色区分用户输入与 AI 回复(width 100% 铺满整行);左缩进 2 格,不再用竖条标记。
    const lines = item.text.split("\n");
    return (
      <Box flexDirection="column" marginTop={1} width="100%">
        {lines.map((ln, i) => (
          <Box key={i} width="100%" backgroundColor={c("panel")}>
            <Text color={c("ink")}>{"  "}{ln || " "}</Text>
          </Box>
        ))}
      </Box>
    );
  }
  if (item.kind === "assistant") {
    return (
      <Box marginTop={1}>
        <Text>{renderMarkdown(item.text)}</Text>
      </Box>
    );
  }
  if (item.kind === "reasoning") {
    // 思考块(暗色,复刻 CC):默认只留末 REASONING_CAP 行、每行一屏宽,ctrl+o/--verbose 全量。
    const lines = item.text.split("\n").map((l) => l.trim()).filter(Boolean);
    const shown = expanded ? lines : lines.slice(-REASONING_CAP).map((l) => oneRow(l));
    const folded = !expanded && (lines.length > REASONING_CAP || shown.some((l, i) => l !== lines[lines.length - shown.length + i]));
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("dim")}>{t("ui.reasoning.label")}{folded ? t("ui.reasoning.more", lines.length) : ""}</Text>
        {shown.map((l, i) => <Text key={i} color={c("dim")}>  {l}</Text>)}
      </Box>
    );
  }
  if (item.kind === "todo") {
    // 复选框清单(复刻 CC):完成项划淡,进行中高亮。
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("jade")}>{t("ui.row.todoTitle")}</Text>
        {item.items.map((t, i) => (
          <Text
            key={i}
            color={t.status === "completed" ? c("dim") : t.status === "in_progress" ? c("gold") : c("ink")}
            strikethrough={t.status === "completed"}
          >
            {"  "}{TODO_ICON[t.status]} {t.content}
          </Text>
        ))}
      </Box>
    );
  }
  if (item.kind === "tool") {
    // ● 意图 + 小结;⎿ 子块展示真实输出。echo 工具(Bash/grep…)默认显;其余默认折叠,ctrl+o 展开。
    const out = item.output ?? [];
    const showOut = (item.echo || expanded) && out.length > 0;
    const collapsedHint = !showOut && out.length > 0; // 有内容但默认未展开
    const { shown, hidden } = clampLines(out, expanded ? Infinity : TOOL_OUT_CAP);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text color={item.ok ? c("jade") : c("vermilion")}>● </Text>
          <Text color={c("ink")}>{item.label}</Text>
          {item.detail ? <Text color={item.ok ? c("dim") : c("vermilion")}>  {item.detail}</Text> : null}
          {collapsedHint ? <Text color={c("dim")}>  {t("ui.row.expandHint")}</Text> : null}
        </Box>
        {expanded && item.rawArgs ? <Text color={c("dim")}>  ⎿ {t("ui.row.args")} {item.rawArgs}</Text> : null}
        {showOut ? shown.map((l, i) => (
          <Text key={i} color={c("dim")}>  {i === 0 ? "⎿ " : "  "}{oneRow(l, expanded)}</Text>
        )) : null}
        {showOut && hidden > 0 ? <Text color={c("dim")}>  {t("ui.row.moreLines", hidden)}</Text> : null}
      </Box>
    );
  }
  if (item.kind === "diff") {
    // 优先用工具给的 ```diff 行(带行号+上下文);上下文空格前缀=暗色,- 红 + 绿,正文语法高亮。
    if (item.rows && item.rows.length) {
      const { shown, hidden } = clampLines(item.rows, expanded ? Infinity : 40);
      const col = (sign: string) => (sign === "+" ? c("jade") : sign === "-" ? c("vermilion") : c("dim"));
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text color={c("jade")}>
            ● {t("ui.row.edit")} {item.path} <Text color={c("dim")}>(-{item.removed.length} +{item.added.length})</Text>
          </Text>
          {shown.map((r, i) => {
            const sign = r[0] ?? " ";
            return (
              <Text key={i}>
                <Text color={col(sign)}>{"  "}{sign}</Text>
                <Text>{hl(r.slice(1), item.lang)}</Text>
              </Text>
            );
          })}
          {hidden > 0 ? <Text color={c("dim")}>{"  "}{t("ui.row.moreLines", hidden)}</Text> : null}
        </Box>
      );
    }
    // 退回:无 ```diff 块时用 old/new 构造(行号可选)。
    const cap = expanded ? Infinity : 40;
    const start = item.startLine ?? 0;
    const rows: Array<["-" | "+", string, number]> = [
      ...item.removed.map((l, i) => ["-", l, start + i] as ["-" | "+", string, number]),
      ...item.added.map((l, i) => ["+", l, start + i] as ["-" | "+", string, number]),
    ];
    const { shown, hidden } = clampLines(rows, cap);
    const num = (n: number) => (start ? String(n).padStart(4) + " " : "");
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={c("jade")}>
          ● {t("ui.row.edit")} {item.path} <Text color={c("dim")}>(-{item.removed.length} +{item.added.length})</Text>
        </Text>
        {shown.map(([sign, l, n], i) => (
          <Text key={i} color={sign === "+" ? c("jade") : c("vermilion")}>
            {"  "}{sign} <Text color={c("dim")}>{num(n)}</Text>{hl(l, item.lang)}
          </Text>
        ))}
        {hidden > 0 ? <Text color={c("dim")}>{"  "}{t("ui.row.moreLines", hidden)}</Text> : null}
      </Box>
    );
  }
  return (
    <Box marginTop={1}>
      <Text color={c("dim")}>{item.text}</Text>
    </Box>
  );
}
