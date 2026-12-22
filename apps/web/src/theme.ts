import { useSyncExternalStore } from "react";
import { readStorage, writeStorage } from "./storage.ts";

type ThemePreference = "system" | "light" | "dark";
type ThemeScheme = "light" | "dark";
type ProseFont = "wenkai" | "sans" | "mono";
type FontSize = number;
type ChatWidth = "standard" | "wide";

export const THEME_PRESETS = ["paper", "slate", "graphite", "lagoon"] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];

const THEME_STORAGE_KEY = "eevee-theme";
const THEME_PRESET_STORAGE_KEY = "eevee-theme-preset";
const DEFAULT_THEME_PRESET: ThemePreset = "paper";
const PROSE_FONT_STORAGE_KEY = "eevee-prose-font";
const FONT_SIZE_STORAGE_KEY = "eevee-font-size";
const CHAT_WIDTH_STORAGE_KEY = "eevee-chat-width";

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 20;
const DEFAULT_FONT_SIZE = 15;

function clampFontSize(value: number) {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(value)));
}

function parseFontSize(value: string | null | undefined) {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? clampFontSize(parsed) : DEFAULT_FONT_SIZE;
}

export function resolveTheme(storage: Pick<Storage, "getItem"> | undefined, prefersDark: boolean) {
  const storedPreference = storage?.getItem(THEME_STORAGE_KEY);
  const storedPreset = storage?.getItem(THEME_PRESET_STORAGE_KEY);
  const preference: ThemePreference =
    storedPreference === "light" || storedPreference === "dark" ? storedPreference : "system";
  const preset = THEME_PRESETS.find((id) => id === storedPreset) ?? DEFAULT_THEME_PRESET;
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
  root.dataset.theme = scheme;
  root.dataset.themePreset = preset;
  root.dataset.proseFont = proseFont;
  root.dataset.fontSize = String(fontSize);
  root.dataset.chatWidth = chatWidth;
  root.style.setProperty("--ev-reading-size", `${fontSize / 16}rem`);
  root.style.setProperty("--ev-code-size", `${(fontSize - 1.5) / 16}rem`);
  globalThis.requestAnimationFrame?.(() => {
    const color = getComputedStyle(root).getPropertyValue("--ev-canvas").trim();
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
  });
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
