import React, { useRef, useState } from "react";
import { Box, Text } from "ink";
import { normalizeGatewayUrl } from "../../../config/gateway_url.js";
import { t } from "../../../i18n/i18n.js";
import type { Background } from "../../background.js";
import { semHex } from "../../theme.js";
import type { OnboardingDeps } from "../Onboarding.js";
import { Select } from "../Select.js";
import { InputStep } from "./InputStep.js";
import { KeyStep } from "./KeyStep.js";

interface GatewayProps extends Pick<OnboardingDeps, "validate" | "fetchModels"> {
  bg: Background;
  onReady: (meta: { baseUrl: string; model: string }, key: string) => Promise<void>;
  onCancel: () => void;
}

export function CustomGateway({ bg, fetchModels, validate, onReady, onCancel }: GatewayProps) {
  const [step, setStep] = useState<"url" | "key" | "model">("url");
  const [baseUrl, setBaseUrl] = useState("");
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const submitted = useRef(false);
  // 现有 profile 用 deepseek 表示自定义 OpenAI 兼容网关，请求始终走用户输入的 baseUrl。
  const provider = "deepseek";
  const acceptModel = async (model: string, credential = key) => {
    const result = await validate({ provider, baseUrl, key: credential, model });
    if (!result.ok) return t(`validate.reason.${result.reason}`);
    await onReady({ baseUrl, model }, credential);
  };
  const acceptKey = async (value: string) => {
    const ids = await fetchModels({ provider, baseUrl, key: value }).catch(() => []);
    if (ids.length === 1) return acceptModel(ids[0]!, value);
    setKey(value);
    setModels(ids);
    setError("");
    setStep("model");
  };
  const selectModel = async (model: string) => {
    if (submitted.current) return;
    submitted.current = true;
    setChecking(true);
    setError("");
    try {
      const problem = await acceptModel(model);
      if (problem) setError(problem);
    } catch {
      setError(t("validate.reason.unreachable"));
    } finally {
      submitted.current = false;
      setChecking(false);
    }
  };
  const retryKey = () => { setKey(""); setError(""); setStep("key"); };
  if (step === "url") return <InputStep bg={bg} title={t("ui.account.baseUrlPrompt")} onCancel={onCancel}
    onSubmit={(value) => {
      const url = normalizeGatewayUrl(value);
      if (!url) return t("onboard.gateway.invalidUrl");
      setBaseUrl(url);
      setStep("key");
    }} />;
  if (step === "key") return <KeyStep bg={bg} provider="custom" onSubmit={acceptKey} onAbort={onCancel} />;
  if (!models.length) return <InputStep bg={bg} title={t("ui.account.modelPrompt")}
    pendingLabel={t("onboard.key.validating")} onSubmit={acceptModel} onCancel={onCancel} />;
  return (
    <Box flexDirection="column">
      <Text color={semHex("dim", bg)}>{t("onboard.gateway.selectModel")}</Text>
      <Select bg={bg} items={models.map((id) => ({ label: id, value: id }))} limit={8}
        onSelect={(id) => { void selectModel(id); }} onCancel={retryKey} disabled={checking} />
      {checking && <Text color={semHex("dim", bg)}>{t("onboard.key.validating")}</Text>}
      {error && <Text color={semHex("vermilion", bg)}>{error}</Text>}
    </Box>
  );
}
