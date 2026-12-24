import { Interpreter } from "../../src/interpreter.ts";
import { Builtin, Closure, Element, Namespace, Poison, UNKNOWN } from "../../src/values.ts";

const checked = new WeakSet<object>();

function violation(value: unknown, path: string): string | undefined {
  if (typeof value === "function") return `${path} is a native function`;
  if (typeof value === "symbol") return value === UNKNOWN ? undefined : `${path} is a symbol`;
  if (typeof value === "bigint") return `${path} is a bigint`;
  if (typeof value !== "object" || value === null || checked.has(value)) return undefined;
  checked.add(value);
  if (value instanceof Closure || value instanceof Poison) return undefined;
  if (value instanceof Builtin || value instanceof Namespace) {
    for (const [name, member] of value.members) {
      const problem = violation(member, `${path}.${name}`);
      if (problem) return problem;
    }
    return undefined;
  }
  if (value instanceof Element)
    return violation(value.props, `${path}.props`) ?? violation(value.children, `${path}.children`);
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== null)
    return `${path} has a host prototype`;
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    if (typeof key === "symbol") return `${path} has a symbol key`;
    const descriptor = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
    if (!("value" in descriptor)) return `${path}.${key} is an accessor`;
    const problem = violation(descriptor.value, `${path}.${key}`);
    if (problem) return problem;
  }
  return undefined;
}

// Checks every value the evaluator produces, binds, or passes, including ones the program never shows.
export function watchValues(): { violations: string[]; seen: () => number; stop: () => void } {
  const violations: string[] = [];
  let count = 0;
  const inspect = (value: unknown, where: string) => {
    count += 1;
    const problem = violation(value, where);
    if (problem) violations.push(problem);
  };
  const { eval: evaluate, call, bind, method } = Interpreter.prototype;
  Object.assign(Interpreter.prototype, {
    eval(this: Interpreter, ...args: Parameters<typeof evaluate>) {
      const value = evaluate.apply(this, args);
      inspect(value, "eval");
      return value;
    },
    call(this: Interpreter, ...args: Parameters<typeof call>) {
      for (const value of args[1]) inspect(value, "argument");
      const value = call.apply(this, args);
      inspect(value, "result");
      return value;
    },
    bind(this: Interpreter, ...args: Parameters<typeof bind>) {
      inspect(args[1], "binding");
      return bind.apply(this, args);
    },
    method(this: Interpreter, ...args: Parameters<typeof method>) {
      const value = method.apply(this, args);
      inspect(value, "method");
      return value;
    },
  });
  return {
    violations,
    seen: () => count,
    stop: () => {
      Object.assign(Interpreter.prototype, { eval: evaluate, call, bind, method });
    },
  };
}

const INTRINSICS = [
  Object,
  Function,
  Array,
  String,
  Number,
  Boolean,
  Symbol,
  Math,
  JSON,
  Reflect,
  Intl,
  Date,
  RegExp,
  Map,
  Set,
  WeakMap,
  Promise,
  Error,
  RangeError,
  Proxy,
  Intl.NumberFormat,
  Intl.Collator,
  Intl.DateTimeFormat,
  globalThis,
];

type Snapshot = Map<object, Map<PropertyKey, PropertyDescriptor>>;

function describeHost(targets: Iterable<object>): Snapshot {
  return new Map(
    [...targets].map((target) => {
      // Node installs its own symbols on globalThis lazily; only named globals matter here.
      const keys = Reflect.ownKeys(target).filter(
        (key) => target !== globalThis || typeof key === "string",
      );
      return [
        target,
        new Map(
          keys.map((key) => [
            key,
            Object.getOwnPropertyDescriptor(target, key) as PropertyDescriptor,
          ]),
        ),
      ];
    }),
  );
}

export function hostSnapshot(): Snapshot {
  const targets = new Set<object>([Object.getPrototypeOf([][Symbol.iterator]())]);
  for (const intrinsic of INTRINSICS) {
    targets.add(intrinsic);
    const { prototype } = intrinsic as { prototype?: object };
    if (prototype) targets.add(prototype);
  }
  return describeHost(targets);
}

export function hostChanges(before: Snapshot): string[] {
  const changes: string[] = [];
  for (const [target, now] of describeHost(before.keys())) {
    const then = before.get(target) as Map<PropertyKey, PropertyDescriptor>;
    for (const key of new Set([...then.keys(), ...now.keys()])) {
      const [a, b] = [then.get(key), now.get(key)];
      const same =
        a &&
        b &&
        Object.is(a.value, b.value) &&
        a.get === b.get &&
        a.set === b.set &&
        a.writable === b.writable &&
        a.configurable === b.configurable &&
        a.enumerable === b.enumerable;
      if (!same) changes.push(String(key));
    }
  }
  return changes;
}
