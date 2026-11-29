import React, { useRef, useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { t } from "../../../i18n/i18n.js";
import type { Background } from "../../background.js";
import { semHex } from "../../theme.js";

interface InputProps {
  bg: Background;
  title: string;
  hint?: string;
  secret?: boolean;
  pendingLabel?: string;
  onSubmit: (value: string) => Promise<string | void> | string | void;
  onCancel: () => void;
}

// onSubmit 成功时由父组件推进步骤；返回错误文本时保留输入，允许修改和重试。
export function InputStep({ bg, title, hint, secret, pendingLabel, onSubmit, onCancel }: InputProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitted = useRef(false);
  const submit = async () => {
    if (submitted.current) return;
    const entry = value.trim();
    if (!entry) { onCancel(); return; }
    submitted.current = true;
    setBusy(true);
    setError("");
    try {
      const problem = await onSubmit(entry);
      if (!problem) return;
      setError(problem);
    } catch {
      setError(t("validate.reason.unreachable"));
    }
    submitted.current = false;
    setBusy(false);
  };
  usePaste((text) => {
    if (!submitted.current) setValue((s) => s + text.trim());
  });
  useInput((ch, key) => {
    if (submitted.current) return;
    if (key.escape) { onCancel(); return; }
    if (key.return) { void submit(); return; }
    if (key.backspace || key.delete) setValue((s) => s.slice(0, -1));
    else if (ch && !key.ctrl && !key.meta) setValue((s) => s + ch);
  });
  return (
    <Box flexDirection="column">
      <Text color={semHex("dim", bg)}>{title}</Text>
      {hint && <Text color={semHex("dim", bg)}>{hint}</Text>}
      <Text color={semHex("ink", bg)}>› {secret ? "•".repeat(Math.min(value.length, 32)) : value}</Text>
      {busy && pendingLabel && <Text color={semHex("dim", bg)}>{pendingLabel}</Text>}
      {error && <Text color={semHex("vermilion", bg)}>{error}</Text>}
    </Box>
  );
}
