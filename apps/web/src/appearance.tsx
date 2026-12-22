import { Minus, Monitor, Moon, Plus, Sun } from "lucide-react";
import { useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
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
        <h3 id="appearance-theme">{t("Theme")}</h3>
        <fieldset className="appearance-presets" aria-labelledby="appearance-theme">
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
        <h3 id="appearance-font">{t("Reading font")}</h3>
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
        <h3 id="appearance-font-size">{t("Reading size")}</h3>
        <FontSizeStepper value={fontSize} change={setFontSize} />
        <p className="settings-row-note">
          {t(
            "Text in the conversation, Tickets, documents and code. To enlarge everything, zoom the page in your browser.",
          )}
        </p>
        <div className="appearance-sample" aria-hidden="true">
          <Markdown
            source={t("**Tests pass.** Retries now back off to 60 seconds, set in `retry.ts`.")}
          />
        </div>
      </div>
      <div className="settings-inline-row">
        <h3 id="appearance-width">{t("Chat width")}</h3>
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
        aria-label={t("Reading size")}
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
