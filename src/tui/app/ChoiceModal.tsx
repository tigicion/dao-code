import React, { useState } from "react";
import { Box, Text, type Key } from "ink";
import { t } from "../../i18n/i18n.js";
import type { ChoiceMeta } from "../../tools/types.js";
import { truncateWidth } from "../width.js";
import { buildChoice, choiceLayout, stripEnum, type ChoiceState } from "./choice.js";
import type { Paint } from "./types.js";

// 结构化选择(AskUserQuestion 带 options):单选用 数字/↑↓ + Enter;多选用 checkbox(空格/数字切换 + Enter)。
// 自动附"其他(自己输入)"(该行即内联输入框)与"先讨论一下"两项。

export type ChoiceCtl = ReturnType<typeof useChoice>;

/** onAnswer:用户的选择/输入(反显到 transcript);onInterrupt:ESC 后打断回合。 */
export function useChoice({ onAnswer, onInterrupt }: { onAnswer: (val: string) => void; onInterrupt: () => void }) {
  const [choice, setChoice] = useState<ChoiceState | null>(null);
  const [choiceIdx, setChoiceIdx] = useState(0);
  const [choiceChecked, setChoiceChecked] = useState<Set<number>>(new Set()); // 多选已勾选的下标
  const [choiceWarn, setChoiceWarn] = useState(false); // 多选下空集回车 → 提示先勾选,而非静默提交
  const [fillInput, setFillInput] = useState(""); // "自己输入"行的文本

  const open = (question: string, options: string[], multi?: boolean, meta?: ChoiceMeta) =>
    new Promise<string>((resolve) => {
      setChoice(buildChoice(question, options, multi, meta, resolve));
      setChoiceIdx(0); setChoiceChecked(new Set()); setChoiceWarn(false);
    });

  const handleKey = (ch: string, key: Key) => {
    if (!choice) return;
    const { nOpt, total, doneRowIdx, fillIdx, discussIdx } = choiceLayout(choice);
    // 用户的选择/输入要反显到 transcript(和主输入框 onSubmit 一样),否则用户看不到自己答了什么。
    const done = (val: string) => {
      onAnswer(val);
      choice.resolve(val);
      setChoice(null);
      setFillInput("");
      setChoiceChecked(new Set());
      setChoiceWarn(false);
    };
    // 选"先讨论一下":把讨论意向作 tool 结果返回给模型,让模型据此收尾(生成回复而非继续干活)。
    // 不 abort——abort 会打断模型,导致模型看不到 tool 结果、无法生成"好的,我们讨论一下"这类收尾回复。
    const discuss = () => { done(t("ui.choice.discussValue")); };
    const toggle = (i: number) => { setChoiceWarn(false); setChoiceChecked((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; }); };
    const submitMulti = () => { // 提交已勾选;空集不静默提交,提示先勾选(避免误触丢问题)
      const picked = [...choiceChecked].sort((a, b) => a - b).map((i) => choice.options[i]!);
      if (!picked.length) { setChoiceWarn(true); return; }
      done(picked.join(", "));
    };
    const submitFill = () => { // 提交"自己输入"行的自由文本(多选则并入已勾选项)
      const custom = fillInput.trim();
      if (choice.multi) {
        const picked = [...choiceChecked].sort((a, b) => a - b).map((i) => choice.options[i]!);
        if (custom) picked.push(custom);
        done(picked.length ? picked.join(", ") : t("ui.choice.noneSelected"));
      } else done(custom || t("ui.choice.empty"));
    };
    // 移动焦点(函数式更新,正确处理连续按键);落到"自己输入"行则置空,准备直接输入(灰色提示态)。
    const moveBy = (d: number) => setChoiceIdx((i) => { const ni = Math.max(0, Math.min(total - 1, i + d)); if (ni === fillIdx) setFillInput(""); return ni; });
    const jumpTo = (ni: number) => { setChoiceIdx(ni); if (ni === fillIdx) setFillInput(""); };
    // ESC 中断:把回合让给用户(先 resolve 避免 tool_call 悬空致 400,再打断)。
    if (key.escape) { done("[用户中断]"); onInterrupt(); return; }

    // 焦点在"自己输入"行:该行就是内联输入框——按键即编辑(数字/空格也算文本),回车提交,上下移动离开。
    if (choiceIdx === fillIdx) {
      if (key.return) { submitFill(); return; }
      if (key.upArrow) { moveBy(-1); return; }
      if (key.downArrow) { moveBy(1); return; }
      if (key.backspace || key.delete) { setFillInput((s) => s.slice(0, -1)); return; }
      if (ch && !key.ctrl && !key.meta) { setFillInput((s) => s + ch); return; }
      return;
    }
    // 数字键:跳到该项。单选直接触发;多选切换勾选(仅正常项);跳到"自己输入"行则置空待输入。
    if (ch && /[1-9]/.test(ch)) {
      const i = Number(ch) - 1;
      if (i < total) {
        if (choice.multi && i < nOpt) { setChoiceIdx(i); toggle(i); }
        else if (!choice.multi) {
          if (i < nOpt) done(choice.options[i]!);
          else if (i === fillIdx) jumpTo(i);
          else discuss();
        } else jumpTo(i);
      }
      return;
    }
    if (key.upArrow) { moveBy(-1); return; }
    if (key.downArrow) { moveBy(1); return; }
    // 空格(多选):切换当前正常项的勾选。
    if (choice.multi && ch === " ") {
      if (choiceIdx < nOpt) toggle(choiceIdx);
      return;
    }
    if (key.return) {
      if (choiceIdx === discussIdx) discuss();
      else if (choiceIdx === doneRowIdx) submitMulti();      // 多选:在"完成"行回车 → 提交
      else if (choice.multi) toggle(choiceIdx);               // 多选:在正常项回车 → 勾选(不结束,可继续选)
      else done(choice.options[choiceIdx]!);                  // 单选:回车即选中
    }
  };

  // 焦点在"自己输入"行才接受粘贴。
  const handlePaste = (text: string) => {
    if (choice && choiceIdx === choiceLayout(choice).fillIdx) setFillInput((s) => s + text);
  };

  return { state: choice, idx: choiceIdx, checked: choiceChecked, warn: choiceWarn, fillInput, open, handleKey, handlePaste };
}

export function ChoiceModal({ ctl, c }: { ctl: ChoiceCtl; c: Paint }) {
  const { state: choice, idx: choiceIdx, checked: choiceChecked, warn: choiceWarn, fillInput } = ctl;
  if (!choice) return null;
  const { nOpt, extras, fillIdx } = choiceLayout(choice);
  const nExtra = extras.length;
  // 窗口滚动:仅选项部分,extras 始终在底部独立显示,保底 5 行;带说明的选项占 2 行
  const rowsPer = choice.details.some(Boolean) ? 2 : 1;
  const WIN = Math.max(5, Math.min(nOpt, Math.floor(((process.stdout.rows ?? 40) - 15 - nExtra) / rowsPer)));
  const start = nOpt <= WIN ? 0 : Math.max(0, Math.min(
    (choiceIdx < nOpt ? choiceIdx : nOpt - 1) - Math.floor(WIN / 2),
    nOpt - WIN
  ));
  const shownOpts = choice.options.slice(start, start + WIN);
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
      {choice.header || choice.progress ? (
        <Text color={c("dim")}>{[choice.header, choice.progress].filter(Boolean).join(" · ")}</Text>
      ) : null}
      <Text color={c("jade")}>{choice.question}</Text>
      {start > 0 ? <Text color={c("dim")}>{t("ui.resume.more", start)}</Text> : null}
      {shownOpts.map((o, j) => {
        const i = start + j;
        const focused = i === choiceIdx;
        const box = choice.multi ? (choiceChecked.has(i) ? "[x] " : "[ ] ") : "";
        const detail = choice.details[i];
        return (
          <Box key={i} flexDirection="column">
            <Text color={focused ? c("jade") : c("ink")}>
              {focused ? "❯ " : "  "}{i + 1}. {box}{stripEnum(o)}
            </Text>
            {detail ? <Text color={c("dim")}>{"     "}{truncateWidth(detail, Math.max(10, (process.stdout.columns ?? 80) - 12))}</Text> : null}
          </Box>
        );
      })}
      {start + WIN < nOpt ? <Text color={c("dim")}>{t("ui.resume.moreBelow", nOpt - start - WIN)}</Text> : null}
      {extras.map((o, j) => {
        const i = nOpt + j;
        const focused = i === choiceIdx;
        if (i === fillIdx) {
          return (
            <Text key={i} color={focused ? c("jade") : c("dim")}>
              {focused ? "❯ " : "  "}{i + 1}. {focused
                ? (fillInput ? <Text color={c("ink")}>{fillInput}</Text> : <Text color={c("dim")}>{t("ui.choice.fillActive")}</Text>)
                : <Text color={c("dim")}>{t("ui.choice.fill")}</Text>}
              {focused ? <Text color={c("jade")}>▎</Text> : null}
            </Text>
          );
        }
        return (
          <Text key={i} color={focused ? c("jade") : c("ink")}>
            {focused ? "❯ " : "  "}{i + 1}. {o}
          </Text>
        );
      })}
      <Text color={c("dim")}>
        {choiceIdx === fillIdx
          ? t("ui.choice.hintFill")
          : choice.multi ? t("ui.choice.hintMulti") : t("ui.choice.hintSingle")}
      </Text>
      {choiceWarn ? <Text color={c("vermilion")}>{t("ui.choice.warn")}</Text> : null}
    </Box>
  );
}
