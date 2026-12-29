import { pickLabel, useLocale } from "../../i18n.ts";
import { THEME_PRESETS, useThemeSettings } from "../../store/settings-store.ts";
import { SegmentedControl } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import "./settings.css";

export function SettingsSurface({ active }: SurfaceProps) {
  const locale = useLocale();
  const settings = useThemeSettings();
  const presets = pickLabel(
    locale,
    ["纸笺", "青岩", "石墨", "泻湖"],
    ["Paper", "Slate", "Graphite", "Lagoon"],
  );
  const mode = pickLabel(locale, "明暗模式", "Color scheme");
  const language = pickLabel(locale, "语言", "Language");
  return (
    <div className="panel-scroll panel-inset settings-preview" hidden={!active}>
      <h1 className="panel-title">{pickLabel(locale, "外观与语言", "Appearance and language")}</h1>
      <label>
        {pickLabel(locale, "主题预设", "Theme")}
        <select
          value={settings.preset}
          onChange={(event) => {
            const preset = THEME_PRESETS.find((item) => item === event.currentTarget.value);
            if (preset) settings.setPreset(preset);
          }}
        >
          {THEME_PRESETS.map((preset, i) => (
            <option key={preset} value={preset}>
              {presets[i]}
            </option>
          ))}
        </select>
      </label>
      <div>
        {mode}
        <SegmentedControl
          value={settings.preference}
          label={mode}
          onChange={settings.setPreference}
          options={[
            { value: "system", label: pickLabel(locale, "跟随系统", "System") },
            { value: "light", label: pickLabel(locale, "浅色", "Light") },
            { value: "dark", label: pickLabel(locale, "深色", "Dark") },
          ]}
        />
      </div>
      <label>
        {pickLabel(locale, "阅读字号", "Reading size")} · {settings.fontSize}px
        <input
          type="range"
          min={12}
          max={20}
          value={settings.fontSize}
          onChange={(event) => settings.setFontSize(event.currentTarget.valueAsNumber)}
        />
      </label>
      <div>
        {language}
        <SegmentedControl
          value={locale}
          label={language}
          onChange={settings.setLocale}
          options={[
            { value: "zh-CN", label: "简体中文" },
            { value: "en", label: "English" },
          ]}
        />
      </div>
    </div>
  );
}
