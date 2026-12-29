import type { Locale } from "./store/settings-store.ts";

export { type Locale, useLocale } from "./store/settings-store.ts";

export function pickLabel<T>(locale: Locale, zh: T, en: T) {
  return locale === "zh-CN" ? zh : en;
}
