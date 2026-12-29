import { Minus, Monitor, Moon, Plus, RotateCcw, Sun } from "lucide-react";
import { useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import {
  DEFAULT_FONT_SIZE,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  THEME_PRESETS,
  type ThemePreset,
  useTheme,
} from "./theme.ts";

export const THEME_PRESET_LABELS = {
  paper: "Paper",
  slate: "Slate",
  graphite: "Graphite",
  lagoon: "Lagoon",
} as const satisfies Record<ThemePreset, LocaleKey>;

const modes = [
  ["system", "System", Monitor],
  ["light", "Light", Sun],
  ["dark", "Dark", Moon],
] as const;

const readingFonts = [
  ["wenkai", "Serif"],
  ["sans", "Sans"],
  ["mono", "Mono"],
] as const;

export function Appearance() {
  const { t, locale, setLocale } = useI18n();
  const {
    preference,
    scheme,
    preset,
    proseFont,
    fontSize,
    setPreference,
    setPreset,
    setProseFont,
    setFontSize,
  } = useTheme();
  return (
    <div className="appearance">
      <fieldset className="appearance-presets" aria-label={t("Theme")}>
        {THEME_PRESETS.map((id) => (
          <button
            key={id}
            type="button"
            className="appearance-preset"
            aria-pressed={preset === id}
            onClick={() => setPreset(id)}
          >
            <span
              className="theme-preview"
              data-theme-preset={id}
              data-theme={scheme}
              aria-hidden="true"
            >
              <span className="theme-preview-sidebar">
                <span />
                <span />
                <span />
              </span>
              <span className="theme-preview-page">
                <span className="theme-preview-line" />
                <span className="theme-preview-line" />
                <span className="theme-preview-line" />
              </span>
              <span className="theme-preview-main">
                <span className="theme-preview-bubble" />
                <span className="theme-preview-line" />
                <span className="theme-preview-line" />
                <span className="theme-preview-composer">
                  <span />
                </span>
              </span>
            </span>
            {t(THEME_PRESET_LABELS[id])}
          </button>
        ))}
      </fieldset>
      <div className="settings-inline-row">
        <span id="appearance-mode">{t("Color scheme")}</span>
        <fieldset className="segments appearance-modes" aria-labelledby="appearance-mode">
          {modes.map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={preference === value}
              onClick={() => setPreference(value)}
            >
              <Icon /> {t(label)}
            </button>
          ))}
        </fieldset>
      </div>
      <div className="settings-inline-row">
        <span id="appearance-language">{t("Language")}</span>
        <fieldset className="segments appearance-pair" aria-labelledby="appearance-language">
          <button
            type="button"
            className="tab"
            lang="zh-CN"
            aria-pressed={locale === "zh-CN"}
            onClick={() => setLocale("zh-CN")}
          >
            中文
          </button>
          <button
            type="button"
            className="tab"
            lang="en"
            aria-pressed={locale === "en"}
            onClick={() => setLocale("en")}
          >
            English
          </button>
        </fieldset>
      </div>
      <div className="settings-inline-row">
        <span id="appearance-font">{t("Reading font")}</span>
        <fieldset className="segments appearance-modes" aria-labelledby="appearance-font">
          {readingFonts.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={proseFont === value}
              onClick={() => setProseFont(value)}
            >
              {t(label)}
            </button>
          ))}
        </fieldset>
      </div>
      <div className="settings-inline-row">
        <label id="appearance-font-size" htmlFor="reading-size">
          {t("Reading size")}
        </label>
        <div className="settings-row-actions">
          {fontSize !== DEFAULT_FONT_SIZE && (
            <button
              type="button"
              className="icon"
              aria-label={t("Reset reading size")}
              title={t("Reset reading size")}
              onClick={() => setFontSize(DEFAULT_FONT_SIZE)}
            >
              <RotateCcw />
            </button>
          )}
          <FontSizeStepper value={fontSize} change={setFontSize} />
        </div>
        <div className="appearance-sample" aria-hidden="true">
          <Markdown
            source={t(
              "**Tests passed.** The Router set the retry delay to 60 seconds in `src/重试.ts:42`.",
            )}
          />
        </div>
      </div>
    </div>
  );
}

function FontSizeStepper({ value, change }: { value: number; change: (size: number) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string>();
  const commit = (text: string | undefined) => {
    if (text !== undefined) {
      const parsed = Number(text.trim());
      if (Number.isFinite(parsed) && parsed > 0) change(parsed);
    }
    setDraft(undefined);
  };
  return (
    <fieldset className="segments appearance-size" aria-labelledby="appearance-font-size">
      <button
        type="button"
        className="tab"
        aria-label={t("Decrease font size")}
        disabled={value <= FONT_SIZE_MIN}
        onClick={() => {
          setDraft(undefined);
          change(value - 1);
        }}
      >
        <Minus />
      </button>
      <input
        type="number"
        inputMode="numeric"
        min={FONT_SIZE_MIN}
        max={FONT_SIZE_MAX}
        id="reading-size"
        value={draft ?? value}
        onChange={(event) => {
          setDraft(event.target.value);
          const parsed = Number(event.target.value);
          if (Number.isInteger(parsed) && parsed >= FONT_SIZE_MIN && parsed <= FONT_SIZE_MAX)
            change(parsed);
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      <span className="appearance-size-unit">px</span>
      <button
        type="button"
        className="tab"
        aria-label={t("Increase font size")}
        disabled={value >= FONT_SIZE_MAX}
        onClick={() => {
          setDraft(undefined);
          change(value + 1);
        }}
      >
        <Plus />
      </button>
    </fieldset>
  );
}

export function ThemeToggle() {
  const { t } = useI18n();
  const { scheme, setPreference } = useTheme();
  const dark = scheme === "dark";
  const label = t(dark ? "Switch to light mode" : "Switch to dark mode");
  return (
    <button
      type="button"
      className="icon"
      aria-label={label}
      title={label}
      onClick={() => setPreference(dark ? "light" : "dark")}
    >
      {dark ? <Sun /> : <Moon />}
    </button>
  );
}
