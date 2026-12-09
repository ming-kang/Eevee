import { Check, Minus, Monitor, Moon, Plus, Sun } from "lucide-react";
import { useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import {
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

const chatWidths = [
  ["standard", "Standard"],
  ["wide", "Wide"],
] as const;

export function Appearance() {
  const { t, locale, setLocale } = useI18n();
  const {
    preference,
    scheme,
    preset,
    proseFont,
    fontSize,
    chatWidth,
    setPreference,
    setPreset,
    setProseFont,
    setFontSize,
    setChatWidth,
  } = useTheme();
  return (
    <div className="appearance">
      <section className="appearance-theme">
        <h3 id="appearance-preset">{t("Theme preset")}</h3>
        <fieldset className="appearance-presets" aria-labelledby="appearance-preset">
          {THEME_PRESETS.map(({ id, swatches }) => (
            <button
              key={id}
              type="button"
              className="appearance-preset"
              aria-pressed={preset === id}
              onClick={() => setPreset(id)}
              style={{ background: swatches[scheme][0], color: swatches[scheme][3] }}
            >
              <span className="flex justify-between gap-2">
                {t(THEME_PRESET_LABELS[id])}
                {preset === id && <Check className="size-4" />}
              </span>
              <span className="appearance-swatches" aria-hidden="true">
                {swatches[scheme].map((color) => (
                  <span key={color} style={{ background: color }} />
                ))}
              </span>
            </button>
          ))}
        </fieldset>
      </section>
      <div className="settings-inline-row">
        <h3 id="appearance-mode">{t("Color scheme")}</h3>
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
        <h3 id="appearance-font">{t("Reading Font")}</h3>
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
        <h3 id="appearance-font-size">{t("Font size")}</h3>
        <FontSizeStepper value={fontSize} change={setFontSize} />
      </div>
      <div className="settings-inline-row">
        <h3 id="appearance-width">{t("Chat Width")}</h3>
        <fieldset className="segments appearance-pair" aria-labelledby="appearance-width">
          {chatWidths.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={chatWidth === value}
              onClick={() => setChatWidth(value)}
            >
              {t(label)}
            </button>
          ))}
        </fieldset>
      </div>
      <div className="settings-inline-row">
        <h3 id="appearance-language">{t("Language / 语言")}</h3>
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
        aria-label={t("Font size")}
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
