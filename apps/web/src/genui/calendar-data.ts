import { calendarDay } from "@eevee/genui";
import type { Locale } from "../i18n-core.ts";

export function calendarWeeks(start: string, duration: number, locale: Locale) {
  const offset = locale === "zh-CN" ? 1 : 0;
  const date = new Date(`${start}T00:00:00Z`);
  const lead = (date.getUTCDay() + 7 - offset) % 7;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const labels = Array.from({ length: 7 }, (_, i) =>
    weekday.format(date.getTime() + (i - lead) * 86400000),
  );
  const length = Math.ceil((lead + duration + 1) / 7) * 7;
  const dates = Array.from({ length }, (_, i) => calendarDay(start, i - lead));
  return { dates, labels, lead };
}

export function focusDay(key: string, index: number, duration: number) {
  switch (key) {
    case "ArrowLeft":
      return Math.max(0, index - 1);
    case "ArrowRight":
      return Math.min(duration, index + 1);
    case "ArrowUp":
      return Math.max(0, index - 7);
    case "ArrowDown":
      return Math.min(duration, index + 7);
    case "Home":
      return 0;
    case "End":
      return duration;
  }
}
