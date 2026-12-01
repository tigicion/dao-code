import React from "react";
import { Box, Text } from "ink";
import { t } from "../../i18n/i18n.js";
import type { Paint, StatusInfo } from "./types.js";

export function StatusBar({
  status,
  c,
  bgShells,
}: {
  status: StatusInfo;
  c: Paint;
  bgShells?: number;
}) {
  const pct = (status.cacheHitRatio * 100).toFixed(0);
  const fmt = (n: number) => (n < 1000 ? String(n) : (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k");
  return (
    <Box marginTop={1}>
      <Text color={c("dim")}>
        {/* 耗时只在上方 live 行显示一次,这里不再重复 */}
        {status.longTask ? <Text color={c("gold")}>{t("ui.status.longTask")}</Text> : ""}
        {status.yolo ? <Text color={c("vermilion")}>{t("ui.status.yolo")} </Text> : ""}
        {/* 模式只在非默认时标出:normal 是默认态,展示它只会让人困惑 */}
        {bgShells && bgShells > 0 ? <Text color={c("gold")}>⎈ {bgShells} shell{bgShells > 1 ? "s" : ""} · </Text> : ""}
        {status.accountName ? <Text color={c("jade")}>{status.accountName}/</Text> : null}
        {status.model} · {t("ui.status.input")} {fmt(status.promptTokens)} · {t("ui.status.output")} {fmt(status.completionTokens)} · {t("ui.status.cacheHit")} {pct}% · {t("ui.status.context")} {fmt(status.contextUsed)}/{fmt(status.contextWindow)}
        {status.branch ? ` · ⎇ ${status.branch}` : ""}
        {status.version ? ` · v${status.version}` : ""}
        {status.sessionId ? ` · ${status.sessionId}` : ""}
      </Text>
    </Box>
  );
}
