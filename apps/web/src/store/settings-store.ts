import { useSyncExternalStore } from "react";

export const THEME_PRESETS = ["paper", "slate", "graphite", "lagoon"] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];
export type Locale = "zh-CN" | "en";
export type ThemePreference = "system" | "light" | "dark";
export type ProseFont = "wenkai" | "sans" | "mono";
type Preferences = {
  preset: ThemePreset;
  preference: ThemePreference;
  proseFont: ProseFont;
  fontSize: number;
  locale: Locale;
};

const keys = {
  preset: "eevee-theme-preset",
  preference: "eevee-theme",
  proseFont: "eevee-prose-font",
  fontSize: "eevee-font-size",
  locale: "eevee:locale",
} satisfies Record<keyof Preferences, string>;

function read(key: keyof Preferences) {
  try {
    return globalThis.window?.localStorage.getItem(keys[key]) ?? null;
  } catch {
    return null;
  }
}

function size(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.max(12, Math.min(20, Math.round(value))) : 16;
}

function preferences(): Preferences {
  const preset = read("preset");
  const preference = read("preference");
  const font = read("proseFont");
  const locale = read("locale");
  const language = globalThis.navigator?.language ?? "zh-CN";
  return {
    preset: THEME_PRESETS.find((id) => id === preset) ?? "paper",
    preference: preference === "dark" || preference === "light" ? preference : "system",
    proseFont: font === "wenkai" || font === "mono" ? font : "sans",
    fontSize: size(Number(read("fontSize"))),
    locale:
      locale === "en" || locale === "zh-CN"
        ? locale
        : language.toLowerCase().startsWith("zh")
          ? "zh-CN"
          : "en",
  };
}

const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
const resolveScheme = (preference: ThemePreference) =>
  preference === "system" ? (media?.matches ? ("dark" as const) : ("light" as const)) : preference;
const listeners = new Set<() => void>();

function apply(prefs: Preferences) {
  const scheme = resolveScheme(prefs.preference);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.theme = scheme;
    root.dataset.themePreset = prefs.preset;
    root.dataset.proseFont = prefs.proseFont;
    root.style.removeProperty("color-scheme");
    root.style.setProperty("--reading-size", `${prefs.fontSize}px`);
    root.lang = prefs.locale;
  }
  return { ...prefs, scheme };
}

let current = apply(preferences());
function update(prefs: Preferences) {
  current = apply(prefs);
  for (const listener of listeners) listener();
}

function set<K extends keyof Preferences>(key: K, value: Preferences[K]) {
  try {
    globalThis.window?.localStorage.setItem(keys[key], String(value));
  } catch {}
  update({ ...current, [key]: value });
}
const actions = {
  setPreset: (value: ThemePreset) => set("preset", value),
  setPreference: (value: ThemePreference) => set("preference", value),
  setFontSize: (value: number) => set("fontSize", size(value)),
  setProseFont: (value: ProseFont) => set("proseFont", value),
  setLocale: (value: Locale) => set("locale", value),
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    media?.addEventListener("change", schemeChange);
    window.addEventListener("storage", storageChange);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      media?.removeEventListener("change", schemeChange);
      window.removeEventListener("storage", storageChange);
    }
  };
}

function schemeChange() {
  if (current.preference === "system") update(current);
}
function storageChange(event: StorageEvent) {
  if (!event.key || Object.values(keys).includes(event.key)) update(preferences());
}

export function useThemeSettings() {
  return { ...useSyncExternalStore(subscribe, () => current), ...actions };
}

export function useLocale() {
  return useSyncExternalStore(subscribe, () => current.locale);
}
