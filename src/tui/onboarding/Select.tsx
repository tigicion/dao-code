import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { Background } from "../background.js";
import { semHex } from "../theme.js";

export interface SelectItem { label: string; value: string }

export function Select({
  items, initialIndex = 0, bg, onSelect, onCancel, limit = items.length, disabled = false,
}: {
  items: SelectItem[]; initialIndex?: number; bg: Background; onSelect: (value: string) => void;
  onCancel?: () => void; limit?: number; disabled?: boolean;
}) {
  const [idx, setIdx] = useState(Math.min(Math.max(initialIndex, 0), items.length - 1));
  useInput((_ch, key) => {
    if (disabled) return;
    if (key.escape) onCancel?.();
    else if (key.downArrow) setIdx((i) => (i + 1) % items.length);
    else if (key.upArrow) setIdx((i) => (i - 1 + items.length) % items.length);
    else if (key.return) onSelect(items[idx]!.value);
  });
  const c = (sem: Parameters<typeof semHex>[0]) => semHex(sem, bg);
  const start = Math.max(0, idx - limit + 1);
  return (
    <Box flexDirection="column">
      {items.slice(start, start + limit).map((it, i) => (
        <Text key={it.value} color={start + i === idx ? c("jade") : c("ink")}>
          {start + i === idx ? "▸ " : "  "}{it.label}
        </Text>
      ))}
    </Box>
  );
}
