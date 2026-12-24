import type { Interpreter } from "./interpreter.ts";
import { describe } from "./values.ts";

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

// Dates are "YYYY-MM-DD" text counted in UTC, so results never depend on the clock or time zone.
function dayOf(value: unknown): number | undefined {
  const parts = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!parts) return undefined;
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  const real = year >= 1000 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real ? time / DAY_MS : undefined;
}

export function isMoment(value: unknown): boolean {
  if (typeof value !== "string") return Number.isFinite(value);
  if (value.length > 32) return false;
  const [day, time] = value.split("T", 2);
  return dayOf(day) !== undefined && (time === undefined || Number.isFinite(Date.parse(value)));
}

function epochDay(vm: Interpreter, value: unknown): number {
  const day = dayOf(value);
  if (day !== undefined) return day;
  const got = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : describe(value);
  return vm.fail(`Expected a date such as "2027-01-06" but got ${got}.`);
}

export function addDays(vm: Interpreter, [date, days]: unknown[]): string {
  const amount = Math.trunc(vm.number(days));
  const time = (epochDay(vm, date) + amount) * DAY_MS;
  const result =
    Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : "";
  if (!/^[1-9]\d{3}-/.test(result))
    return vm.fail("The date is out of range. Use years 1000 to 9999.");
  return result.slice(0, 10);
}

export function daysBetween(vm: Interpreter, [from, to]: unknown[]): number {
  return epochDay(vm, to) - epochDay(vm, from);
}

export function formatDate(vm: Interpreter, [date]: unknown[]): string {
  vm.charge(10);
  const key = vm.locale ?? "";
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(vm.locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      weekday: "short",
      timeZone: "UTC",
    });
    formatters.set(key, formatter);
  }
  return formatter.format(epochDay(vm, date) * DAY_MS);
}
