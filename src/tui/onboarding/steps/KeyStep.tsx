import React from "react";
import type { Provider } from "../../../config/profiles.js";
import { t } from "../../../i18n/i18n.js";
import type { Background } from "../../background.js";
import { InputStep } from "./InputStep.js";

export function KeyStep({ bg, provider, onSubmit, onAbort }: {
  bg: Background;
  provider: Provider | "custom";
  onSubmit: (key: string) => Promise<string | void>;
  onAbort: () => void;
}) {
  const hasHelp = ["deepseek", "volcengine", "qianfan", "zhipu", "minimax"].includes(provider);
  return <InputStep bg={bg} title={t("onboard.key.title")} secret
    hint={hasHelp ? t(`onboard.key.help.${provider}`) : undefined}
    pendingLabel={t(provider === "custom" ? "ui.account.fetchingModels" : "onboard.key.validating")}
    onSubmit={onSubmit} onCancel={onAbort} />;
}
