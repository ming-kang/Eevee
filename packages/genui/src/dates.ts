import type { Interpreter } from "./interpreter.ts";
import { describe, record } from "./values.ts";

const DAY_MS = 86_400_000;
const DAY_MINUTES = 24 * 60;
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

export function dateProblem(text: string) {
  if (dayOf(text) === undefined) return 'needs a calendar date such as "2028-02-29"';
}

export function timeProblem(text: string) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)) return 'needs local time such as "09:30"';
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

function isoDay(day: number): string | undefined {
  const time = day * DAY_MS;
  const result =
    Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : "";
  return /^[1-9]\d{3}-/.test(result) ? result.slice(0, 10) : undefined;
}

export function calendarDay(start: string, offset: number) {
  const day = dayOf(start);
  if (day !== undefined && Number.isInteger(offset)) return isoDay(day + offset);
}

export function addDays(vm: Interpreter, [date, days]: unknown[]): string {
  const amount = Math.trunc(vm.number(days));
  return (
    isoDay(epochDay(vm, date) + amount) ??
    vm.fail("The date is out of range. Use years 1000 to 9999.")
  );
}

export function daysBetween(vm: Interpreter, [from, to]: unknown[]): number {
  return epochDay(vm, to) - epochDay(vm, from);
}

function clock(vm: Interpreter, value: unknown) {
  const text = typeof value === "string" ? value : "";
  const date = text[10] === "T" ? text.slice(0, 10) : undefined;
  const time = date ? text.slice(11) : text;
  if (date) epochDay(vm, date);
  if (timeProblem(time)) return vm.fail('Expected a time such as "09:30" or "2028-03-01T09:30".');
  return { date, minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) };
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;

function shift(vm: Interpreter, [value, amount]: unknown[], unit: number) {
  const instant = typeof value === "string" && INSTANT.test(value) ? value : undefined;
  const { date, minutes } = clock(vm, instant?.slice(0, 16) ?? value);
  const change = typeof amount === "number" ? amount * unit : NaN;
  const total = minutes + change;
  if (!Number.isSafeInteger(change) || !Number.isSafeInteger(total))
    return vm.fail("Shift the clock by a whole number of minutes within the safe integer range.");
  const remainder = ((total % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(Math.floor(remainder / 60))}:${pad(remainder % 60)}`;
  if (!date) return time;
  const day = addDays(vm, [date, Math.floor(total / DAY_MINUTES)]);
  return `${day}T${time}${instant?.slice(16) ?? ""}`;
}

export const addHours = (vm: Interpreter, args: unknown[]) => shift(vm, args, 60);
export const addMinutes = (vm: Interpreter, args: unknown[]) => shift(vm, args, 1);

const zones = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(vm: Interpreter, zone: unknown) {
  if (
    typeof zone !== "string" ||
    zone.length > 64 ||
    !/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)
  )
    return vm.fail('Expected an IANA time zone such as "Asia/Shanghai" or "UTC".');
  const saved = zones.get(zone);
  if (saved) return saved;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    if (zones.size >= 32) zones.clear();
    zones.set(zone, formatter);
    return formatter;
  } catch {
    return vm.fail('Unknown time zone. Use an IANA name such as "Europe/London".');
  }
}

// An explicit offset disambiguates repeated local times when daylight saving ends.
export function inTimeZone(vm: Interpreter, [instant, zone]: unknown[]) {
  vm.charge(500);
  if (
    typeof instant !== "string" ||
    !INSTANT.test(instant) ||
    dateProblem(instant.slice(0, 10)) ||
    timeProblem(instant.slice(11, 16))
  )
    return vm.fail(
      'Expected an instant with a time zone offset, such as "2028-03-01T09:30+08:00" or "2028-03-01T01:30Z".',
    );
  const utc = Date.parse(instant);
  const parts = Object.fromEntries(
    zoneFormatter(vm, zone)
      .formatToParts(utc)
      .map(({ type, value }) => [type, value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const day = dayOf(date);
  if (day === undefined) return vm.fail("The local date is out of range. Use years 1000 to 9999.");
  const local = record();
  local.date = date;
  local.time = `${parts.hour}:${parts.minute}`;
  local.offsetMinutes =
    day * DAY_MINUTES + Number(parts.hour) * 60 + Number(parts.minute) - utc / 60_000;
  return local;
}

export function formatTime(vm: Interpreter, [value]: unknown[]): string {
  const { minutes } = clock(vm, value);
  vm.charge(10);
  const key = `time:${vm.locale ?? ""}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(vm.locale, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
    });
    formatters.set(key, formatter);
  }
  return formatter.format(minutes * 60_000);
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
