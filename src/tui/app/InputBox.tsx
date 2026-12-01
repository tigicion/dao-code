import React from "react";
import { Box, Text } from "ink";
import { t, tips } from "../../i18n/i18n.js";
import { slashMatches } from "../../skills/skills.js";
import { visibleCommands } from "./editor.js";
import type { AppDeps, Paint } from "./types.js";

// 输入框 + 斜杠命令面板 + @文件候选 + 底部提示行。

const MAX_SLASH_MENU = 10; // 菜单最多列几条,超出提示继续输入筛选(避免刷屏)

export function InputBox({ input, cursor, busy, exitArmed, tick, deps, c }: {
  input: string;
  cursor: number;
  busy: boolean;
  exitArmed: boolean;
  tick: number;
  deps: Pick<AppDeps, "commands" | "listInvocableSkills" | "completeFiles">;
  c: Paint;
}) {
  // 带密钥的旧账户命令(/account add <key>)在输入框里遮住密钥。
  const displayedInput = input.replace(/^(\s*\/accounts?\s+add\s+)(\S+)/, (_, prefix: string, key: string) => prefix + "•".repeat(key.length));
  return (
    <Box flexDirection="column" marginTop={1}>
      {/* 输入行加圆角边框,交互时清晰可辨(活跃=青玉,运行中=暗);补全/提示行在框外。 */}
      <Box borderStyle="round" borderColor={busy ? c("dim") : c("jade")} paddingX={1}>
        <Text>
          <Text color={busy ? c("dim") : c("jade")}>{busy ? "⏎ " : "› "}</Text>
          {displayedInput.slice(0, cursor)}
          <Text color={c("jade")}>▎</Text>
          {displayedInput.slice(cursor)}
        </Text>
      </Box>
      {input.startsWith("/") && !input.includes(" ") ? (() => {
        // 命令面板(参考):竖排,左命令右简介,列对齐;过多则截断并提示继续输入筛选。
        // 候选 = 内置命令 + 可 /调用的 skill(内置命令在前,skill 在后)。
        const cmdMatched = visibleCommands(deps.commands).filter((c) => ("/" + c.name).startsWith(input));
        const skillMatched = (deps.listInvocableSkills?.() ?? [])
          .filter((s) => slashMatches(s.slug, input))
          .map((s) => ({ name: s.slug, desc: s.description }));
        const matched = cmdMatched.length + skillMatched.length;
        if (matched === 0) return <Text color={c("dim")}>{t("ui.cmd.noMatch")}</Text>;
        const cmdShown = cmdMatched.slice(0, MAX_SLASH_MENU);
        const skillShown = skillMatched.slice(0, Math.max(0, MAX_SLASH_MENU - cmdShown.length));
        const allShown = [...cmdShown.map((c) => ({ name: c.name, desc: t(c.help) })), ...skillShown];
        const w = Math.max(...allShown.map((x) => x.name.length)) + 3; // "/name" 列宽(含 / 与右侧间距)
        return (
          <Box flexDirection="column">
            {allShown.map((x) => (
              <Text key={x.name}>
                {"  "}
                <Text color={c("jade")}>{("/" + x.name).padEnd(w)}</Text>
                <Text color={c("dim")}>{x.desc}</Text>
              </Text>
            ))}
            {matched > allShown.length ? (
              <Text color={c("dim")}>{t("ui.cmd.more", matched - allShown.length)}</Text>
            ) : null}
          </Box>
        );
      })() : null}
      {(() => {
        const m = displayedInput.slice(0, cursor).match(/@(\S*)$/);
        const matches = m && deps.completeFiles ? deps.completeFiles(m[1] ?? "") : [];
        return matches.length ? (
          <Text color={c("dim")}>{"  "}{matches.slice(0, 6).join("  ")}  <Text color={c("jade")}>{t("ui.complete.tab")}</Text></Text>
        ) : null;
      })()}
      {/* 底部提示(CC 风格,克制的暗色一行,无 emoji):Ctrl+C 武装态优先;运行中=可排队;空闲=轮换一条 tip。 */}
      <Text color={exitArmed ? c("gold") : c("dim")}>
        {"  "}
        {exitArmed
          ? t("ui.hint.ctrlcExit")
          : busy
            ? t("ui.hint.running")
            : input
              ? ""
              : tips()[Math.floor(tick / 110) % tips().length]}
      </Text>
    </Box>
  );
}
