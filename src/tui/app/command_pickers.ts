import { useRef } from "react";
import { t } from "../../i18n/i18n.js";
import type { PickerCtl, PickerItem, PickerOpts, usePicker } from "./picker.js";
import type { AppDeps } from "./types.js";

// /skills 与 /model 无参时弹出的选择器(共用 App 的模态 picker 实例)。

// 模型列表可见行数:随屏高自适应,4~15 行。
export const modelRowsWindow = () => Math.max(4, Math.min(15, (process.stdout.rows ?? 40) - 12));

// skill 选择器:默认只列【已安装的第三方】技能;内置默认隐藏,批量开关全走快捷键。
const isBundledSkill = (s: { source: string }) => s.source.startsWith("内置");

export function useCommandPickers(
  picker: ReturnType<typeof usePicker<unknown>>,
  deps: AppDeps,
  notice: (text: string) => void,
  refreshStatus: () => void,
) {
  const modelRequest = useRef(0);

  // ⏎/数字翻转选中项、t 显/隐内置、a/A b/B i/I 批量开关;操作后刷新列表并留在选择器里,Esc 关闭。
  const openSkillPicker = () => {
    let all = deps.listSkills?.() ?? [];
    if (!all.length) { notice(t("ui.skill.none")); return; }
    type Skill = (typeof all)[number];
    let showBundled = false;
    const view = (): [PickerItem<Skill>[], PickerOpts<Skill>] => {
      const nBundled = all.filter(isBundledSkill).length;
      const visible = showBundled ? all : all.filter((s) => !isBundledSkill(s));
      return [
        visible.map((s) => ({ label: `${s.on ? "● on " : "○ off"}  ${s.name}  ·  ${s.source}  ·  ${s.detail.slice(0, 40)}`, value: s })),
        {
          title: t("ui.skill.header", nBundled, all.length - nBundled, all.filter((s) => s.on).length, showBundled ? t("ui.skill.showAll") : t("ui.skill.showThird")),
          empty: { text: t("ui.skill.empty", showBundled ? "" : t("ui.skill.thirdWord")), dim: true },
        },
      ];
    };
    const refresh = (ctl: PickerCtl<Skill>, idx?: number) => { all = deps.listSkills?.() ?? all; ctl.update(...view(), idx); };
    const [items, opts] = view();
    void picker.open(items, {
      ...opts,
      footer: [t("ui.skill.help1"), t("ui.skill.help2")],
      window: () => Math.max(5, (process.stdout.rows ?? 40) - 15),
      onKey: (ch, _key, _current, ctl) => {
        if (ch === "t") { showBundled = !showBundled; ctl.update(...view(), 0); return true; } // 显/隐内置
        if (ch === "a" || ch === "A") { deps.batchSkills?.("all", ch === "a"); refresh(ctl); return true; } // 全部 开/关
        if (ch === "b" || ch === "B") { deps.batchSkills?.("bundled", ch === "b"); showBundled = true; refresh(ctl); return true; } // 内置 开/关(顺便显示)
        if (ch === "i" || ch === "I") { deps.batchSkills?.("installed", ch === "i"); refresh(ctl); return true; } // 安装 开/关
        return false;
      },
      onPick: (item, ctl) => { deps.setSkillEnabled?.(item.value.name, !item.value.on); refresh(ctl); return true; }, // 翻转选中
    });
  };

  // 先以"正在获取"空态打开,目录到达后原地填充;Esc 作废进行中的请求,过期结果不覆盖新打开的选择器。
  const openModelPicker = async () => {
    const request = ++modelRequest.current;
    const subtitle = (source: "loading" | "local" | "account" | "plan") => (source === "account" ? undefined : t(`ui.model.${source}`));
    const chosen = picker.open<string>([], {
      title: t("ui.model.pickerTitle"), subtitle: subtitle("loading"), window: modelRowsWindow,
      onKey: (_ch, key) => { if (key.escape) modelRequest.current++; return false; },
    });
    const catalog = await deps.listAccountModels?.().catch(() => null);
    if (request === modelRequest.current) {
      const active = deps.getStatus().model;
      const models = catalog ? catalog.models.map((model) => ({ model, active: model === active })) : deps.listModels?.() ?? [];
      picker.update(
        models.map((m) => ({ label: `${m.active ? "● " : "○ "}${m.model}`, value: m.model })),
        { subtitle: subtitle(catalog?.source ?? "local"), empty: { text: t("ui.model.none") } },
        Math.max(0, models.findIndex((m) => m.active)),
      );
    }
    const m = await chosen;
    if (!m) return;
    try {
      const res = await deps.runCommand("/model " + m);
      if (res.output) notice(res.output);
      refreshStatus();
    } catch (error) { notice(String(error)); }
  };

  return { openSkillPicker, openModelPicker };
}
