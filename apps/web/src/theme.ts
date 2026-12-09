import { useSyncExternalStore } from "react";
import { readStorage, writeStorage } from "./storage.ts";

export type ThemePreference = "system" | "light" | "dark";
export type ThemeScheme = "light" | "dark";
export type ThemePreset = "paper" | "slate" | "graphite" | "lagoon";
export type ProseFont = "wenkai" | "sans" | "mono";
export type FontSize = number;
export type ChatWidth = "standard" | "wide";

export type ThemePresetMeta = {
  readonly id: ThemePreset;
  readonly swatches: {
    readonly light: readonly [string, string, string, string, string];
    readonly dark: readonly [string, string, string, string, string];
  };
};

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  {
    id: "paper",
    swatches: {
      light: [
        "oklch(97.4% 0.005 88)",
        "oklch(94.9% 0.006 84)",
        "oklch(99.4% 0.002 90)",
        "oklch(21.5% 0.008 72)",
        "oklch(53.5% 0.115 44)",
      ],
      dark: [
        "oklch(26.8% 0.007 72)",
        "oklch(23.5% 0.006 70)",
        "oklch(30.8% 0.008 74)",
        "oklch(91% 0.007 84)",
        "oklch(74.5% 0.105 52)",
      ],
    },
  },
  {
    id: "slate",
    swatches: {
      light: [
        "oklch(95.6% 0.012 245)",
        "oklch(92.4% 0.016 245)",
        "oklch(98.6% 0.005 245)",
        "oklch(22% 0.016 250)",
        "oklch(49% 0.125 248)",
      ],
      dark: [
        "oklch(26.8% 0.022 250)",
        "oklch(23.2% 0.02 250)",
        "oklch(31.2% 0.024 250)",
        "oklch(91.5% 0.01 245)",
        "oklch(74.5% 0.115 242)",
      ],
    },
  },
  {
    id: "graphite",
    swatches: {
      light: [
        "oklch(97.2% 0 0)",
        "oklch(94.2% 0 0)",
        "oklch(100% 0 0)",
        "oklch(18% 0 0)",
        "oklch(22% 0 0)",
      ],
      dark: [
        "oklch(26.5% 0 0)",
        "oklch(23% 0 0)",
        "oklch(30.8% 0 0)",
        "oklch(92% 0 0)",
        "oklch(87% 0 0)",
      ],
    },
  },
  {
    id: "lagoon",
    swatches: {
      light: [
        "oklch(95.6% 0.013 155)",
        "oklch(92.4% 0.018 155)",
        "oklch(98.5% 0.006 155)",
        "oklch(22% 0.016 162)",
        "oklch(48% 0.105 160)",
      ],
      dark: [
        "oklch(26.8% 0.022 166)",
        "oklch(23.2% 0.02 166)",
        "oklch(31.2% 0.024 166)",
        "oklch(91.2% 0.012 162)",
        "oklch(75.5% 0.115 160)",
      ],
    },
  },
];

export const THEME_STORAGE_KEY = "eevee-theme";
export const THEME_PRESET_STORAGE_KEY = "eevee-theme-preset";
export const DEFAULT_THEME_PRESET: ThemePreset = "paper";
const PROSE_FONT_STORAGE_KEY = "eevee-prose-font";
const FONT_SIZE_STORAGE_KEY = "eevee-font-size";
const CHAT_WIDTH_STORAGE_KEY = "eevee-chat-width";

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 20;
export const DEFAULT_FONT_SIZE = 15;

export function clampFontSize(value: number) {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(value)));
}

export function parseFontSize(value: string | null | undefined) {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? clampFontSize(parsed) : DEFAULT_FONT_SIZE;
}

export function resolveTheme(storage: Pick<Storage, "getItem"> | undefined, prefersDark: boolean) {
  const storedPreference = storage?.getItem(THEME_STORAGE_KEY);
  const storedPreset = storage?.getItem(THEME_PRESET_STORAGE_KEY);
  const preference: ThemePreference =
    storedPreference === "light" || storedPreference === "dark" ? storedPreference : "system";
  const preset = THEME_PRESETS.find(({ id }) => id === storedPreset)?.id ?? DEFAULT_THEME_PRESET;
  const scheme: ThemeScheme =
    preference === "system" ? (prefersDark ? "dark" : "light") : preference;
  return { preference, preset, scheme };
}

function resolveAppearance(storage: Pick<Storage, "getItem"> | undefined, prefersDark: boolean) {
  const font = storage?.getItem(PROSE_FONT_STORAGE_KEY);
  const size = storage?.getItem(FONT_SIZE_STORAGE_KEY);
  const width = storage?.getItem(CHAT_WIDTH_STORAGE_KEY);
  const proseFont: ProseFont = font === "sans" || font === "mono" ? font : "wenkai";
  const fontSize = parseFontSize(size);
  const chatWidth: ChatWidth = width === "wide" ? width : "standard";
  return { ...resolveTheme(storage, prefersDark), proseFont, fontSize, chatWidth };
}

const media =
  typeof window === "undefined" ? undefined : window.matchMedia("(prefers-color-scheme: dark)");
let currentTheme = resolveAppearance({ getItem: readStorage }, media?.matches ?? false);

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const getSnapshot = () => currentTheme;

function applyTheme(
  root: HTMLElement,
  { preset, scheme, proseFont, fontSize, chatWidth }: typeof currentTheme,
) {
  root.dataset.colorScheme = scheme;
  root.dataset.theme = scheme;
  root.dataset.themePreset = preset;
  root.dataset.proseFont = proseFont;
  root.dataset.fontSize = String(fontSize);
  root.dataset.chatWidth = chatWidth;
  root.style.setProperty("--ev-ui-size", `${fontSize}px`);
  root.style.setProperty("--ev-code-size", `${fontSize - 1.5}px`);
}

function update(next: typeof currentTheme) {
  currentTheme = next;
  applyTheme(document.documentElement, next);
  for (const listener of listeners) listener();
}

if (typeof document !== "undefined") applyTheme(document.documentElement, currentTheme);
media?.addEventListener("change", ({ matches }) => {
  if (currentTheme.preference === "system")
    update({ ...currentTheme, scheme: matches ? "dark" : "light" });
});

function setPreference(preference: ThemePreference) {
  writeStorage(THEME_STORAGE_KEY, preference);
  const scheme = preference === "system" ? (media?.matches ? "dark" : "light") : preference;
  update({ ...currentTheme, preference, scheme });
}

function setPreset(preset: ThemePreset) {
  writeStorage(THEME_PRESET_STORAGE_KEY, preset);
  update({ ...currentTheme, preset });
}

export function setProseFont(proseFont: ProseFont) {
  writeStorage(PROSE_FONT_STORAGE_KEY, proseFont);
  update({ ...currentTheme, proseFont });
}

export function setFontSize(fontSize: FontSize) {
  const next = clampFontSize(fontSize);
  writeStorage(FONT_SIZE_STORAGE_KEY, String(next));
  update({ ...currentTheme, fontSize: next });
}

export function setChatWidth(chatWidth: ChatWidth) {
  writeStorage(CHAT_WIDTH_STORAGE_KEY, chatWidth);
  update({ ...currentTheme, chatWidth });
}

export function useTheme() {
  return {
    ...useSyncExternalStore(subscribe, getSnapshot),
    setPreference,
    setPreset,
    setProseFont,
    setFontSize,
    setChatWidth,
  };
}
