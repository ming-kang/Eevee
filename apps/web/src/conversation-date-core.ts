import { toProblem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";

export function calendarFailure(cause: unknown): { text: LocaleKey; retry: boolean } {
  const { code, offline } = toProblem(cause);
  if (code === "route_not_found" || code === "method_not_allowed") {
    return {
      text: "This Engine doesn’t support the calendar. After your tasks finish, restart the Engine and reload the page.",
      retry: false,
    };
  }
  return {
    text: offline
      ? "Can’t reach Eevee. Check your connection and try again."
      : "Couldn’t load the calendar. Try again in a moment.",
    retry: true,
  };
}

const two = (n: number) => String(n).padStart(2, "0");

export function localDate(date: Date) {
  return `${String(date.getFullYear()).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function shiftMonth(month: string, offset: number) {
  const start = new Date(`${month}-01T12:00`);
  start.setMonth(start.getMonth() + offset);
  return start.getFullYear() < 1 || start.getFullYear() > 9999
    ? month
    : localDate(start).slice(0, 7);
}

export function calendarDays(month: string) {
  const first = new Date(`${month}-01T12:00`);
  const offset = first.getDay();
  first.setMonth(first.getMonth() + 1, 0);
  return Array.from({ length: first.getDate() }, (_, i) => ({
    date: `${month}-${two(i + 1)}`,
    column: 1 + ((offset + i) % 7),
  }));
}

export function nextActiveDate(days: readonly string[], active: string | undefined, key: string) {
  if (key === "Home") return days[0];
  if (key === "End") return days.at(-1);
  if (!active) return;
  const day = Number(active.slice(-2));
  if (key === "ArrowUp" || key === "ArrowLeft") {
    const before = day - (key === "ArrowUp" ? 7 : 1);
    return days.findLast((date) => Number(date.slice(-2)) <= before) ?? days[0];
  }
  if (key === "ArrowDown" || key === "ArrowRight") {
    const after = day + (key === "ArrowDown" ? 7 : 1);
    return days.find((date) => Number(date.slice(-2)) >= after) ?? days.at(-1);
  }
}
