import React from "react";
import { Box, Text, useInput } from "ink";
import type { Background } from "../../background.js";
import { semHex } from "../../theme.js";
import { Select } from "../Select.js";
import { t } from "../../../i18n/i18n.js";
import type { Provider } from "../../../config/profiles.js";

export function ProviderStep({ bg, onPick, onLanguage }: { bg: Background; onPick: (provider: Provider | "custom") => void; onLanguage?: () => void }) {
  useInput((_ch, key) => { if (key.tab) onLanguage?.(); });
  return (
    <Box flexDirection="column">
      <Text color={semHex("dim", bg)}>{t("onboard.provider.title")}</Text>
      <Select
        bg={bg}
        items={[
          { label: t("onboard.provider.deepseek"), value: "deepseek" },
          { label: t("onboard.provider.volcengine"), value: "volcengine" },
          { label: t("onboard.provider.qianfan"), value: "qianfan" },
          { label: t("onboard.provider.minimax"), value: "minimax" },
          { label: t("onboard.provider.zhipu"), value: "zhipu" },
          { label: t("ui.account.providerLabel.openai"), value: "openai" },
          { label: t("ui.account.providerLabel.custom"), value: "custom" },
        ]}
        onSelect={(v) => onPick(v as Provider | "custom")}
      />
      {onLanguage && <Text color={semHex("dim", bg)}>Tab · 中文 / English</Text>}
    </Box>
  );
}
