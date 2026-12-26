import { GenuiError } from "./errors.ts";
import type { Interpreter } from "./interpreter.ts";
import { LIMITS } from "./limits.ts";
import type { AstNode } from "./parser.ts";

export type Rec = Record<string, unknown>;

// Stand-in for data that is only known at run time; every operation on it yields it again.
export const UNKNOWN: unique symbol = Symbol("genui.unknown");
export const FRAGMENT = "#fragment";

export class Env {
  readonly bindings = new Map<string, { value: unknown; mutable: boolean }>();
  readonly parent: Env | undefined;
  constructor(parent?: Env) {
    this.parent = parent;
  }
  declare(name: string, value: unknown, mutable = false): void {
    this.bindings.set(name, { value, mutable });
  }
  find(name: string): { value: unknown; mutable: boolean } | undefined {
    for (let env: Env | undefined = this; env; env = env.parent) {
      const binding = env.bindings.get(name);
      if (binding) return binding;
    }
    return undefined;
  }
}

export class Closure {
  readonly node: AstNode;
  readonly env: Env;
  constructor(node: AstNode, env: Env) {
    this.node = node;
    this.env = env;
  }
}

export class Builtin {
  readonly name: string;
  readonly run: (vm: Interpreter, args: unknown[]) => unknown;
  readonly members: ReadonlyMap<string, unknown>;
  constructor(
    name: string,
    run: Builtin["run"],
    members: Iterable<readonly [string, unknown]> = [],
  ) {
    this.name = name;
    this.run = run;
    this.members = new Map(members);
  }
}

export class Namespace {
  readonly name: string;
  readonly members: ReadonlyMap<string, unknown>;
  constructor(name: string, members: Iterable<readonly [string, unknown]>) {
    this.name = name;
    this.members = new Map(members);
  }
}

export const FAILED_TAG = "#failed";
export const UNKNOWN_TAG = "#unknown";

export class Element {
  readonly tag: string;
  readonly props: Rec;
  readonly children: unknown[];
  readonly offset: number;
  readonly open: boolean;
  key: string | undefined;
  constructor(
    tag: string,
    props: Rec,
    children: unknown[],
    offset: number,
    key?: string,
    open = false,
  ) {
    this.tag = tag;
    this.props = props;
    this.children = children;
    this.offset = offset;
    this.key = key;
    this.open = open;
  }
}

/** Takes the place of a value that failed, or that a later part of the source may still provide. */
export class Poison {
  readonly pending: boolean;
  /** False for a name the program uses as a value but never declares: a component may still have it. */
  readonly declared: boolean;
  constructor(pending: boolean, declared = true) {
    this.pending = pending;
    this.declared = declared;
  }
}

export function isCallable(value: unknown): value is Closure | Builtin {
  return value instanceof Closure || value instanceof Builtin;
}

export function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === null;
}

export function record(): Rec {
  return Object.create(null);
}

export function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (isCallable(value)) return "a function";
  if (value instanceof Element) return "a JSX element";
  if (typeof value === "object") return "a record";
  if (typeof value === "string") return "text";
  return value === undefined ? "undefined" : `a ${typeof value}`;
}

/** 53 bits of cyrb53: the same for the same text, and far too many values to meet by chance. */
export function hash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return ((b & 0x1fffff) * 2 ** 32 + (a >>> 0)).toString(36);
}

interface Budgeted {
  charge(steps: number): void;
}

// Copies host data into the language's value domain: null-prototype records, arrays, primitives.
export function importValue(value: unknown, vm: Budgeted, depth = 0): unknown {
  vm.charge(1);
  if (value === UNKNOWN || value === null) return value;
  if (typeof value === "string") return value.slice(0, LIMITS.stringLength);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object" || depth > 16) return undefined;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value.slice(0, LIMITS.arrayLength))
      items.push(importValue(item, vm, depth + 1));
    return Object.freeze(items);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const copy = record();
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (key === "__proto__" || !descriptor.enumerable || !("value" in descriptor)) continue;
    copy[key] = importValue(descriptor.value, vm, depth + 1);
  }
  return Object.freeze(copy);
}

// Copies even frozen input: shared references would otherwise expand exponentially when the state is saved.
export function toStateValue(
  value: unknown,
  vm: Budgeted,
  size = { cells: 0, chars: 0 },
  depth = 0,
): unknown {
  vm.charge(1);
  size.cells += 1;
  if (typeof value === "string") size.chars += value.length;
  if (size.cells > LIMITS.stateCells || size.chars > LIMITS.stateChars) {
    throw new GenuiError(
      "state",
      `State can hold at most ${LIMITS.stateCells} values and ${LIMITS.stateChars} characters. Store less and derive the rest.`,
    );
  }
  if (value === UNKNOWN || value === null || typeof value !== "object") return value;
  if (
    isCallable(value) ||
    value instanceof Element ||
    value instanceof Namespace ||
    value instanceof Poison
  ) {
    throw new GenuiError(
      "state",
      `State cannot hold ${describe(value)}. Store plain data and derive the rest.`,
    );
  }
  if (depth > 16) throw new GenuiError("state", "State is nested too deeply or refers to itself.");
  if (Array.isArray(value))
    return Object.freeze(value.map((item) => toStateValue(item, vm, size, depth + 1)));
  const copy = record();
  for (const key of Object.keys(value)) {
    size.chars += key.length;
    copy[key] = toStateValue((value as Rec)[key], vm, size, depth + 1);
  }
  return Object.freeze(copy);
}
