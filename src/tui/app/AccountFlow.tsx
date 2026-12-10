import React, { useState } from "react";
import { Box } from "ink";
import { t } from "../../i18n/i18n.js";
import type { Provider } from "../../config/profiles.js";
import { normalizeGatewayUrl } from "../../config/gateway_url.js";
import { InputStep } from "../onboarding/steps/InputStep.js";
import type { PickerItem, PickerOpts, usePicker } from "./picker.js";
import { modelRowsWindow } from "./command_pickers.js";
import type { Background } from "../background.js";
import type { AppDeps, Paint } from "./types.js";

// /account:账户选择器(切换/添加/删除)与添加账户引导(服务商 → [网关地址] → 密钥 → [模型] → 校验)。

export type AccountFlowCtl = ReturnType<typeof useAccountFlow>;

export function useAccountFlow({ deps, picker, askLine, notice, refreshStatus }: {
  deps: AppDeps;
  picker: ReturnType<typeof usePicker<unknown>>;
  askLine: (question: string) => Promise<string>; // 通用单行问答(Esc 返回空串)
  notice: (text: string) => void;
  refreshStatus: () => void;
}) {
  const [progress, setProgress] = useState<"validating" | "fetchingModels" | "updating" | null>(null);
  const [keyPrompt, setKeyPrompt] = useState<{ title: string; resolve: (key: string) => void } | null>(null);

  // 密钥由首启共用的 InputStep 自行收集,不经过通用问答、输入历史或聊天转录。
  const askKey = (title: string) => new Promise<string>((resolve) => setKeyPrompt({ title, resolve }));
  const reasonText = (r?: string) => r === "no_models" ? t("validate.reason.no_models") :
    t(["invalid", "unreachable", "timeout", "http"].includes(r ?? "") ? `ui.reason.${r}` : "ui.reason.unknown");
  // 添加账户流程里的 provider 选择器,null 表示取消。
  // "custom" 是自定义网关(OpenAI 兼容,如京东 llm-gw)分支——不新增 Provider 枚举值,落盘仍用 deepseek 请求路径。
  const askProvider = () => picker.open(
    (["deepseek", "qianfan", "volcengine", "zhipu", "openai", "minimax", "custom"] as const)
      .map((provider): { label: string; value: Provider | "custom" } => ({ label: t(`ui.account.providerLabel.${provider}`), value: provider })),
    { title: t("ui.account.providerPickerTitle") },
  );
  // 自定义网关拉取的模型列表选择器,null 表示取消。列表为空时调用方不会调它(走手动输入)。
  const askGatewayModel = (items: string[]) => picker.open(
    items.map((m) => ({ label: m, value: m })),
    { title: t("ui.account.gatewayModelTitle"), window: modelRowsWindow },
  );
  // 内置账户粘贴密钥即可连接。自定义网关另需地址和模型。
  const runAddAccount = async () => {
    const provider = await askProvider();
    if (!provider) { notice(t("ui.notice.cancelled")); return; }
    let baseUrl: string | undefined;
    if (provider === "custom") {
      while (!baseUrl) {
        const address = (await askLine(t("ui.account.baseUrlPrompt"))).trim();
        if (!address) { notice(t("ui.notice.cancelled")); return; }
        baseUrl = normalizeGatewayUrl(address) ?? undefined;
        if (!baseUrl) notice(t("onboard.gateway.invalidUrl"));
      }
    }
    const key = await askKey(t("ui.account.pastePrompt", t(`ui.account.providerLabel.${provider}`)));
    if (!key) { notice(t("ui.notice.cancelled")); return; }
    let model: string | undefined;
    if (baseUrl) {
      setProgress("fetchingModels");
      const models = await deps.fetchGatewayModels?.(baseUrl, key).catch(() => []) ?? [];
      setProgress(null);
      if (models.length === 1) model = models[0];
      else if (models.length > 1) model = (await askGatewayModel(models)) ?? undefined;
      else model = (await askLine(t("ui.account.modelPrompt"))).trim();
      if (!model) { notice(t("ui.notice.cancelled")); return; }
    }
    setProgress("validating");
    const r = await deps.addAccount?.(key, undefined, provider === "custom" ? "deepseek" : provider, baseUrl, model).catch(() => undefined);
    setProgress(null);
    notice(r?.ok ? t("ui.account.added", r.name ?? "") : t("ui.account.addFailed", reasonText(r?.reason)));
    refreshStatus();
  };
  // /account 账户选择器:switch 模式列出账户 + ➕添加 + 🗑删除;选 🗑 进 delete 模式(只列账户,选中即删),其中 Esc 退回 switch 模式。
  const openAccountPicker = async () => {
    const list = deps.listAccounts?.() ?? [];
    if (!list.length) { void runAddAccount(); return; } // 无账户 → 直接走添加
    type Pick = { action: "switch" | "remove"; name: string } | { action: "add" | "delete" };
    const switchItems: PickerItem<Pick>[] = list.map((a) => ({ label: `${a.active ? "● " : "○ "}${a.name}   ${a.detail}`, value: { action: "switch", name: a.name } }));
    const deleteItems: PickerItem<Pick>[] = list.map((a) => ({ label: `${a.name}   ${a.detail}`, value: { action: "remove", name: a.name } }));
    const switchMode: PickerOpts<Pick> = {
      title: t("ui.account.switchTitle"),
      extraRows: [{ label: t("ui.account.addNew"), value: { action: "add" } }, { label: t("ui.account.deleteEntry"), value: { action: "delete" } }],
      onKey: undefined,
      onPick: (item, ctl) => {
        if (item.value.action !== "delete") return false;
        ctl.update(deleteItems, deleteMode, 0);
        return true;
      },
    };
    const deleteMode: PickerOpts<Pick> = {
      title: t("ui.account.deleteTitle"),
      extraRows: undefined,
      onPick: undefined,
      onKey: (_ch, key, _current, ctl) => {
        if (!key.escape) return false;
        ctl.update(switchItems, switchMode, 0);
        return true;
      },
    };
    const picked = await picker.open(switchItems, switchMode);
    if (!picked) return;
    if (picked.action === "add") void runAddAccount();
    else if ("name" in picked) void updateAccount(picked.name, picked.action);
  };
  const updateAccount = async (name: string, action: "switch" | "remove") => {
    setProgress("updating");
    let message: string;
    try {
      const update = action === "switch" ? deps.switchAccount : deps.removeAccount;
      const ok = update && (await update(name)) !== false;
      message = ok ? t(action === "switch" ? "ui.account.switched" : "ui.account.removed", name) : t("ui.account.updateFailed", name);
    } catch {
      message = t("ui.account.updateFailed", name);
    }
    setProgress(null);
    notice(message);
    refreshStatus();
  };

  const closeKeyPrompt = (value: string) => { keyPrompt?.resolve(value); setKeyPrompt(null); };

  return { progress, keyPrompt, closeKeyPrompt, runAddAccount, openAccountPicker };
}

export function KeyPromptModal({ ctl, bg, c }: { ctl: AccountFlowCtl; bg: Background; c: Paint }) {
  if (!ctl.keyPrompt) return null;
  return (
    <Box marginTop={1} borderStyle="round" borderColor={c("jade")} paddingX={1}>
      <InputStep bg={bg} title={ctl.keyPrompt.title} secret
        onSubmit={(value) => ctl.closeKeyPrompt(value)}
        onCancel={() => ctl.closeKeyPrompt("")} />
    </Box>
  );
}
