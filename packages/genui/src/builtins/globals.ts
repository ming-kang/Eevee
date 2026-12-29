import {
  addDays,
  addHours,
  addMinutes,
  daysBetween,
  formatDate,
  formatTime,
  inTimeZone,
} from "../dates.ts";
import type { Interpreter } from "../interpreter.ts";
import { LIMITS } from "../limits.ts";
import { durationText, isDurationUnit } from "../units.ts";
import {
  Builtin,
  describe,
  Element,
  isCallable,
  isRecord,
  Namespace,
  record,
  UNKNOWN,
} from "../values.ts";
import { optional } from "./shared.ts";

const pure = (name: string, run: Builtin["run"], members?: Iterable<readonly [string, unknown]>) =>
  new Builtin(name, (vm, args) => (args.includes(UNKNOWN) ? UNKNOWN : run(vm, args)), members);

const fields = (vm: Interpreter, value: unknown): [string, unknown][] => {
  if (Array.isArray(value))
    return vm.array(value.map((item, i) => [String(i), item] as [string, unknown]));
  if (!isRecord(value)) return vm.fail(`Expected a record but got ${describe(value)}.`);
  return vm.array(Object.keys(value).map((key) => [key, value[key]] as [string, unknown]));
};

const MATH = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  trunc: Math.trunc,
  sign: Math.sign,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  pow: Math.pow,
  exp: Math.exp,
  log: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  hypot: Math.hypot,
  min: Math.min,
  max: Math.max,
} satisfies Record<string, (...values: number[]) => number>;

const math = new Namespace("Math", [
  ...Object.entries(MATH).map(([name, run]) => {
    const compute = run as (...values: number[]) => number;
    return [
      name,
      pure(`Math.${name}`, (vm, args) => compute(...vm.array(args.map((arg) => vm.number(arg))))),
    ] as const;
  }),
  [
    "random",
    new Builtin("Math.random", (vm) =>
      vm.fail("Math.random is not available: the view must be repeatable. Use fixed data."),
    ),
  ],
  ["PI", Math.PI],
  ["E", Math.E],
  ["LN2", Math.LN2],
  ["LN10", Math.LN10],
  ["SQRT2", Math.SQRT2],
]);

function groupBy(vm: Interpreter, args: unknown[]): unknown {
  const out = record();
  vm.iterate(args[0]).forEach((item, index) => {
    const key = vm.call(args[1], [item, index]);
    if (key === UNKNOWN) return;
    const name = vm.key(key);
    const group = Object.hasOwn(out, name) ? (out[name] as unknown[]) : [];
    group.push(item);
    vm.setField(out, name, group);
  });
  return out;
}

const object = new Namespace("Object", [
  ["keys", pure("Object.keys", (vm, [x]) => fields(vm, x).map(([key]) => key))],
  ["values", pure("Object.values", (vm, [x]) => fields(vm, x).map(([, value]) => value))],
  ["entries", pure("Object.entries", (vm, [x]) => fields(vm, x))],
  [
    "fromEntries",
    pure("Object.fromEntries", (vm, [x]) => {
      const out = record();
      for (const entry of vm.array([...vm.iterate(x)])) {
        const [key, value] = vm.iterate(entry);
        if (key !== UNKNOWN) vm.setField(out, vm.key(key), value);
      }
      return out;
    }),
  ],
  [
    "assign",
    pure("Object.assign", (vm, [target, ...sources]) => {
      if (!isRecord(target))
        return vm.fail(`Object.assign needs a record but got ${describe(target)}.`);
      vm.writable(target);
      for (const source of sources) vm.copy(target, source);
      return target;
    }),
  ],
  ["hasOwn", pure("Object.hasOwn", (vm, [x, key]) => isRecord(x) && Object.hasOwn(x, vm.key(key)))],
  ["groupBy", pure("Object.groupBy", groupBy)],
]);

const array = new Builtin(
  "Array",
  (vm, args) => {
    if (args.length !== 1 || typeof args[0] !== "number") return vm.array([...args]);
    return blank(vm, args[0]);
  },
  [
    ["isArray", pure("Array.isArray", (_vm, [x]) => Array.isArray(x))],
    ["of", new Builtin("Array.of", (vm, args) => vm.array([...args]))],
    [
      "from",
      pure("Array.from", (vm, [source, fn]) => {
        const items = isRecord(source)
          ? blank(vm, vm.number(source.length === UNKNOWN ? 1 : source.length))
          : vm.array([...vm.iterate(source)]);
        return fn === undefined ? items : items.map((item, index) => vm.call(fn, [item, index]));
      }),
    ],
  ],
);

function blank(vm: Interpreter, length: number): unknown[] {
  if (!Number.isInteger(length) || length < 0)
    vm.fail("Array length must be a whole number of zero or more.");
  vm.reserve(length, "array");
  return Array.from({ length }, () => undefined);
}

function stringify(
  vm: Interpreter,
  value: unknown,
  indent: string,
  margin: string,
): string | undefined | typeof UNKNOWN {
  vm.charge(1);
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(vm.string(value));
  if (value === UNKNOWN) return UNKNOWN;
  if (isCallable(value) || value instanceof Element || typeof value !== "object") return undefined;
  return vm.deeper(() => {
    const inner = margin + indent;
    const list = Array.isArray(value);
    const parts: string[] = [];
    let size = 0;
    for (const [key, item] of fields(vm, value)) {
      const text = stringify(vm, item, indent, inner);
      if (text === UNKNOWN) return UNKNOWN;
      if (text === undefined && !list) continue;
      const part = list
        ? (text ?? "null")
        : `${JSON.stringify(vm.string(key))}:${indent && " "}${text}`;
      size += part.length + inner.length + 2;
      if (size > LIMITS.stringLength) vm.reserve(size, "string");
      parts.push(part);
    }
    const [open, close] = list ? "[]" : "{}";
    if (parts.length === 0) return `${open}${close}`;
    return vm.string(
      indent
        ? `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${margin}${close}`
        : `${open}${parts.join(",")}${close}`,
    );
  });
}

const number = pure("Number", (vm, args) => (args.length === 0 ? 0 : vm.number(args[0])), [
  ...(["isInteger", "isFinite", "isNaN", "isSafeInteger"] as const).map((name) => {
    const tests = {
      isInteger: Number.isInteger,
      isFinite: Number.isFinite,
      isNaN: Number.isNaN,
      isSafeInteger: Number.isSafeInteger,
    };
    return [name, pure(`Number.${name}`, (_vm, [x]) => tests[name](x))] as const;
  }),
  ["parseFloat", pure("parseFloat", (vm, [x]) => Number.parseFloat(vm.string(vm.text(x))))],
  [
    "parseInt",
    pure("parseInt", (vm, [x, radix]) =>
      Number.parseInt(vm.string(vm.text(x)), optional(vm, radix)),
    ),
  ],
  ["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
  ["MIN_SAFE_INTEGER", Number.MIN_SAFE_INTEGER],
  ["EPSILON", Number.EPSILON],
]);

export const globals = new Map<string, unknown>([
  ["undefined", undefined],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["Math", math],
  ["Object", object],
  ["Array", array],
  ["Number", number],
  ["String", pure("String", (vm, args) => (args.length === 0 ? "" : vm.text(args[0])))],
  ["Boolean", pure("Boolean", (_vm, [x]) => Boolean(x))],
  [
    "JSON",
    new Namespace("JSON", [
      [
        "stringify",
        pure("JSON.stringify", (vm, [value, , space]) => {
          const indent =
            typeof space === "number"
              ? " ".repeat(Math.max(0, Math.min(10, Math.trunc(space) || 0)))
              : typeof space === "string"
                ? space.slice(0, 10)
                : "";
          return stringify(vm, value, indent, "");
        }),
      ],
    ]),
  ],
  ["addDays", pure("addDays", addDays)],
  ["addHours", pure("addHours", addHours)],
  ["addMinutes", pure("addMinutes", addMinutes)],
  ["daysBetween", pure("daysBetween", daysBetween)],
  ["formatDate", pure("formatDate", formatDate)],
  ["formatTime", pure("formatTime", formatTime)],
  ["inTimeZone", pure("inTimeZone", inTimeZone)],
  [
    "formatDuration",
    pure("formatDuration", (vm, [seconds, pattern]) => {
      if (typeof seconds !== "number" || !Number.isFinite(seconds))
        return vm.fail("formatDuration expects a finite number of seconds.");
      if (pattern !== undefined && !isDurationUnit(pattern))
        return vm.fail("Use m:ss, mm:ss, h:mm:ss or hh:mm:ss for a duration.");
      return durationText(seconds, pattern);
    }),
  ],
  ["parseFloat", number.members.get("parseFloat")],
  ["parseInt", number.members.get("parseInt")],
  ["isNaN", pure("isNaN", (vm, [x]) => Number.isNaN(vm.number(x)))],
  ["isFinite", pure("isFinite", (vm, [x]) => Number.isFinite(vm.number(x)))],
]);
