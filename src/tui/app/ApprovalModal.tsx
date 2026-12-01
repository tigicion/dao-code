import React, { useRef, useState } from "react";
import { Box, Text, type Key } from "ink";
import { t } from "../../i18n/i18n.js";
import type { ApprovalDecision, ApprovalPrompt, ApprovalRequest } from "../../approval/types.js";
import type { AppDeps, Paint } from "./types.js";

// 工具审批模态:一次请求可含多个 gated 工具(逐项 y/s/a/n 决定);并发请求排队逐个显示。

type Pending = { requests: ApprovalRequest[]; resolve: (m: Map<string, ApprovalDecision>) => void };

export type ApprovalCtl = ReturnType<typeof useApproval>;

/** onInterrupt:ESC 全拒后打断回合。 */
export function useApproval(deps: Pick<AppDeps, "tabAttention" | "notify">, onInterrupt: () => void) {
  const [approval, setApproval] = useState<Pending | null>(null);
  const [apIdx, setApIdx] = useState(0); // 审批进行到第几项(多个 gated 工具逐项决定)
  const apDecisions = useRef(new Map<string, ApprovalDecision>());
  // 审批【队列】:并发的审批请求(如两个并行的外部读)排队逐个显示,避免后者 setApproval 覆盖前者、
  // 丢掉前者 resolve 导致该工具调用永不返回、整回合死锁。
  const approvalQueue = useRef<Pending[]>([]);
  const showingApproval = useRef(false);
  const startNextApproval = () => {
    const next = approvalQueue.current.shift();
    if (!next) { showingApproval.current = false; setApproval(null); return; }
    showingApproval.current = true;
    apDecisions.current = new Map();
    setApIdx(0);
    setApproval({ requests: next.requests, resolve: next.resolve });
    const first = next.requests[0];
    if (first) {
      deps.tabAttention?.mark();
      const suffix = next.requests.length > 1 ? `等${next.requests.length}项` : "";
      deps.notify?.("dao", `待确认:${first.toolName}${suffix}`);
    }
  };

  const request: ApprovalPrompt = (requests) =>
    new Promise((resolve) => {
      approvalQueue.current.push({ requests, resolve }); // 入队
      if (!showingApproval.current) startNextApproval(); // 空闲则显示队首,否则排队(防并发覆盖死锁)
    });

  const handleKey = (ch: string, key: Key) => {
    if (!approval) return;
    if (key.escape) {
      // ESC 中断:当前 + 队列里所有待审批一律 deny(空 Map=全拒),清队列,打断回合让位给用户。
      approval.resolve(new Map());
      for (const q of approvalQueue.current) q.resolve(new Map());
      approvalQueue.current = [];
      showingApproval.current = false;
      apDecisions.current = new Map();
      setApproval(null);
      onInterrupt();
      return;
    }
    const reqAp = approval.requests[apIdx];
    // 没有可记的键(硬黑名单/工具自检)→ 只接受"仅本次"。
    const noAlways = !!reqAp?.noPersist || !!reqAp?.dangerous;
    const d: ApprovalDecision | null =
      ch === "y" ? "once" : ch === "s" ? (noAlways ? null : "session") : ch === "a" ? (noAlways ? null : "always") : ch === "n" ? "deny" : null;
    if (d) {
      const req = approval.requests[apIdx];
      if (req) apDecisions.current.set(req.id, d);
      if (apIdx + 1 < approval.requests.length) {
        setApIdx(apIdx + 1); // 还有下一项,继续逐个决定
      } else {
        approval.resolve(new Map(apDecisions.current));
        startNextApproval(); // 解决当前 → 显示队列中的下一个(若有),否则关闭
      }
    }
  };

  return { state: approval, idx: apIdx, request, handleKey };
}

export function ApprovalModal({ ctl, c }: { ctl: ApprovalCtl; c: Paint }) {
  const { state: approval, idx: apIdx } = ctl;
  if (!approval) return null;
  const req = approval.requests[apIdx];
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c("vermilion")} paddingX={1}>
      <Text color={c("vermilion")}>
        {t("ui.approval.title", approval.requests.length > 1 ? ` (${apIdx + 1}/${approval.requests.length})` : "")}
      </Text>
      <Text color={c("ink")}>{(req?.summary ?? "").slice(0, 600).replace(/^/gm, "  ")}</Text>
      {req?.dangerous ? (
        <Text color={c("dim")}>{t("ui.approval.sensitive")}</Text>
      ) : req?.noPersist ? (
        <Text color={c("dim")}>{t("ui.approval.noPersist")}</Text>
      ) : req?.sensitive ? (
        <Text color={c("dim")}>{t("ui.approval.sensitivePlain")}</Text>
      ) : (
        <Text color={c("dim")}>{t("ui.approval.normal")}</Text>
      )}
    </Box>
  );
}
