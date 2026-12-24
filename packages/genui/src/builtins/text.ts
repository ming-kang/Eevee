import type { Interpreter } from "../interpreter.ts";
import { LIMITS, SEARCH_CHARS_PER_STEP } from "../limits.ts";
import { isCallable, isRecord, type Rec } from "../values.ts";
import { integer, optional, table } from "./shared.ts";

function search(vm: Interpreter, text: string, needle: string): void {
  vm.charge((text.length * Math.min(needle.length, text.length)) / SEARCH_CHARS_PER_STEP);
}

function pad(vm: Interpreter, self: string, args: unknown[], side: "start" | "end"): string {
  const length = Math.max(0, integer(vm, args[0]));
  vm.reserve(length, "string");
  const fill = args[1] === undefined ? " " : vm.text(args[1]);
  return side === "start" ? self.padStart(length, fill) : self.padEnd(length, fill);
}

function split(vm: Interpreter, self: string, separator: string): string[] {
  search(vm, self, separator);
  return vm.array(self.split(separator, LIMITS.arrayLength + 1));
}

function replace(vm: Interpreter, self: string, args: unknown[], all: boolean): string {
  const needle = vm.text(args[0]);
  search(vm, self, needle);
  const substitute = (offset: number) =>
    vm.text(isCallable(args[1]) ? vm.call(args[1], [needle, offset, self]) : args[1]);
  if (!all) {
    const offset = self.indexOf(needle);
    return offset < 0
      ? self
      : vm.string(self.slice(0, offset) + substitute(offset) + self.slice(offset + needle.length));
  }
  const parts = split(vm, self, needle);
  let out = parts[0] ?? "";
  let offset = out.length;
  for (const part of parts.slice(1)) {
    out = vm.string(out + substitute(offset) + part, 1);
    offset += needle.length + part.length;
  }
  return vm.string(out);
}

const FORMAT_OPTIONS = new Set(
  "style currency currencyDisplay currencySign unit unitDisplay notation compactDisplay signDisplay useGrouping minimumIntegerDigits minimumFractionDigits maximumFractionDigits minimumSignificantDigits maximumSignificantDigits".split(
    " ",
  ),
);
const COLLATOR_OPTIONS = new Set(["numeric", "sensitivity", "caseFirst"]);
const OPTION_CHARS = 100;

function intl<T extends Intl.NumberFormat | Intl.Collator>(
  vm: Interpreter,
  kind: string,
  args: unknown[],
  allowed: Set<string>,
  create: (locale: string | undefined, options: Rec) => T,
): T {
  const locale = args[0] === undefined ? vm.locale : vm.text(args[0]);
  if (locale && locale.length > OPTION_CHARS) vm.fail("Invalid locale or format options.");
  const options: Rec = {};
  if (isRecord(args[1])) {
    for (const key of Object.keys(args[1])) {
      if (!allowed.has(key))
        vm.fail(`Format option ${key} is not supported. Use ${[...allowed].join(", ")}.`);
      const value = args[1][key];
      if (typeof value === "string" && value.length > OPTION_CHARS)
        vm.fail("Invalid locale or format options.");
      if (value !== undefined) options[key] = typeof value === "object" ? vm.text(value) : value;
    }
  }
  const cacheKey = JSON.stringify([kind, locale, options]);
  let formatter = vm.formatters.get(cacheKey);
  if (!formatter) {
    vm.charge(200);
    try {
      formatter = create(locale, options);
    } catch {
      return vm.fail("Invalid locale or format options.");
    }
    if (vm.formatters.size >= 50) vm.formatters.clear();
    vm.formatters.set(cacheKey, formatter);
  }
  return formatter as T;
}

export const stringMethods = table<string>({
  at: (vm, s, [i]) => s.at(integer(vm, i)),
  charAt: (vm, s, [i]) => s.charAt(integer(vm, i)),
  charCodeAt: (vm, s, [i]) => s.charCodeAt(integer(vm, i)),
  codePointAt: (vm, s, [i]) => s.codePointAt(integer(vm, i)),
  slice: (vm, s, [a, b]) => vm.string(s.slice(integer(vm, a), optional(vm, b))),
  substring: (vm, s, [a, b]) => vm.string(s.substring(integer(vm, a), optional(vm, b))),
  toUpperCase: (vm, s) => vm.string(s.toUpperCase()),
  toLowerCase: (vm, s) => vm.string(s.toLowerCase()),
  trim: (vm, s) => vm.string(s).trim(),
  trimStart: (vm, s) => vm.string(s).trimStart(),
  trimEnd: (vm, s) => vm.string(s).trimEnd(),
  padStart: (vm, s, args) => pad(vm, s, args, "start"),
  padEnd: (vm, s, args) => pad(vm, s, args, "end"),
  repeat(vm, s, [n]) {
    const count = integer(vm, n);
    if (count < 0 || count === Number.POSITIVE_INFINITY)
      vm.fail("repeat needs a finite count of zero or more.");
    vm.reserve(s.length * count, "string");
    return s === "" ? "" : s.repeat(count);
  },
  includes(vm, s, [x]) {
    const needle = vm.text(x);
    search(vm, s, needle);
    return s.includes(needle);
  },
  startsWith: (vm, s, [x, at]) => s.startsWith(vm.string(vm.text(x)), integer(vm, at)),
  endsWith: (vm, s, [x, at]) => s.endsWith(vm.string(vm.text(x)), optional(vm, at)),
  indexOf(vm, s, [x, from]) {
    const needle = vm.text(x);
    search(vm, s, needle);
    return s.indexOf(needle, integer(vm, from));
  },
  lastIndexOf(vm, s, [x]) {
    const needle = vm.text(x);
    search(vm, s, needle);
    return s.lastIndexOf(needle);
  },
  split(vm, s, [separator, limit]) {
    if (separator === undefined) return [s];
    const parts = split(vm, s, vm.text(separator));
    return limit === undefined ? parts : parts.slice(0, integer(vm, limit));
  },
  replace: (vm, s, args) => replace(vm, s, args, false),
  replaceAll: (vm, s, args) => replace(vm, s, args, true),
  concat: (vm, s, args) => vm.string(s + vm.join(args, "")),
  localeCompare(vm, s, [other, ...options]) {
    const text = vm.text(other);
    vm.charge(5 + (s.length + text.length) / 8);
    return intl(
      vm,
      "collator",
      options,
      COLLATOR_OPTIONS,
      (l, o) => new Intl.Collator(l, o),
    ).compare(s, text);
  },
  toString: (_vm: Interpreter, s: string) => s,
});

function digits(vm: Interpreter, value: unknown, min: number, max: number): number {
  vm.charge(5);
  const count = integer(vm, value, min);
  if (count < min || count > max) vm.fail(`Digits must be between ${min} and ${max}.`);
  return count;
}

export const numberMethods = table<number>({
  toFixed: (vm, n, [d]) => n.toFixed(digits(vm, d, 0, 100)),
  toPrecision: (vm, n, [d]) => (d === undefined ? String(n) : n.toPrecision(digits(vm, d, 1, 100))),
  toString(vm: Interpreter, n: number, [radix]: unknown[]) {
    if (radix === undefined) return String(n);
    vm.charge(15);
    return n.toString(digits(vm, radix, 2, 36));
  },
  toLocaleString(vm: Interpreter, n: number, args: unknown[]) {
    vm.charge(10);
    return intl(vm, "number", args, FORMAT_OPTIONS, (l, o) => new Intl.NumberFormat(l, o)).format(
      n,
    );
  },
});
