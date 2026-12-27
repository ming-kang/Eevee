import type { Interpreter } from "../interpreter.ts";
import { CHARS_PER_STEP, LIMITS } from "../limits.ts";
import { isCallable, isRecord, UNKNOWN } from "../values.ts";
import { integer, optional, table } from "./shared.ts";

const each = (
  vm: Interpreter,
  fn: unknown,
  item: unknown,
  index: number,
  self: unknown[],
): unknown => {
  vm.charge(1);
  return vm.call(fn, [item, index, self]);
};
const truthy = (value: unknown): boolean => Boolean(value);

interface Keyed {
  item: unknown;
  key: string;
}

function sort(vm: Interpreter, items: unknown[], compare: unknown): unknown[] {
  if (compare !== undefined && !isCallable(compare))
    vm.fail("sort needs a compare function such as (a, b) => a - b.");
  const order = (a: unknown, b: unknown): number => {
    vm.charge(1);
    if (!compare) {
      const [x, y] = [(a as Keyed).key, (b as Keyed).key];
      vm.charge(Math.min(x.length, y.length) / 32);
      return x < y ? -1 : x > y ? 1 : 0;
    }
    const result = vm.call(compare, [a, b]);
    return result === UNKNOWN ? 0 : vm.number(result) || 0;
  };
  const keyed = (item: unknown): Keyed => ({
    item,
    key: item === undefined || item === UNKNOWN ? "" : vm.text(item),
  });
  let source = vm.array(compare ? [...items] : items.map(keyed));
  for (let width = 1; width < source.length; width *= 2) {
    const target: unknown[] = [];
    for (let start = 0; start < source.length; start += width * 2) {
      const middle = Math.min(start + width, source.length);
      const end = Math.min(start + width * 2, source.length);
      let [left, right] = [start, middle];
      while (left < middle || right < end) {
        const takeLeft = right >= end || (left < middle && order(source[left], source[right]) <= 0);
        target.push(source[takeLeft ? left++ : right++]);
      }
    }
    vm.charge(target.length);
    source = target;
  }
  return compare ? source : source.map((entry) => (entry as Keyed).item);
}

function overwrite(vm: Interpreter, self: unknown[], items: unknown[]): unknown[] {
  vm.writable(self);
  items.forEach((item, index) => {
    self[index] = item;
  });
  self.length = items.length;
  return self;
}

function flat(vm: Interpreter, items: unknown[], depth: number, out: unknown[] = []): unknown[] {
  return vm.deeper(() => {
    for (const item of items) {
      vm.charge(1);
      if (Array.isArray(item) && depth > 0) flat(vm, item, depth - 1, out);
      else if (out.push(item) > LIMITS.arrayLength) vm.reserve(out.length, "array");
    }
    return out;
  });
}

function find(vm: Interpreter, self: unknown[], fn: unknown, reverse = false): number {
  for (let step = 0; step < self.length; step += 1) {
    const index = reverse ? self.length - 1 - step : step;
    if (truthy(each(vm, fn, self[index], index, self))) return index;
  }
  return -1;
}

/** Whether an item settles it by its answer; UNKNOWN when only an unknown answer might. */
function decide(vm: Interpreter, self: unknown[], fn: unknown, settling: boolean): unknown {
  let unknown = false;
  const settled = self.some((item, index) => {
    const answer = each(vm, fn, item, index, self);
    if (answer !== UNKNOWN) return truthy(answer) === settling;
    unknown = true;
    return false;
  });
  if (settled) return settling;
  return unknown ? UNKNOWN : !settling;
}

function reduce(vm: Interpreter, self: unknown[], args: unknown[], reverse: boolean): unknown {
  const order = vm.array(self.map((_, index) => (reverse ? self.length - 1 - index : index)));
  if (args.length < 2 && order.length === 0)
    vm.fail("reduce on an empty array needs an initial value.");
  let total = args.length < 2 ? self[order.shift() as number] : args[1];
  for (const index of order) total = vm.call(args[0], [total, self[index], index, self]);
  return total;
}

function splice(
  vm: Interpreter,
  self: unknown[],
  args: unknown[],
): { kept: unknown[]; removed: unknown[] } {
  vm.charge(self.length / 8);
  const from = integer(vm, args[0]);
  const start = from < 0 ? Math.max(0, self.length + from) : Math.min(from, self.length);
  const count = args.length < 2 ? self.length - start : Math.max(0, integer(vm, args[1]));
  const kept = [...self.slice(0, start), ...args.slice(2), ...self.slice(start + count)];
  return { kept: vm.array(kept), removed: self.slice(start, start + count) };
}

function chargeScan(vm: Interpreter, self: unknown[], value: unknown): void {
  vm.charge(self.length / 8);
  if (typeof value === "string" && value.length > CHARS_PER_STEP)
    for (const item of self) vm.chargeEquality(item, value);
}

const cannotFind = (vm: Interpreter, self: unknown[], value: unknown): boolean =>
  vm.isVague(value) || (isRecord(value) && self.some((item) => vm.blends.has(item as object)));

const identical = (self: unknown[], value: unknown): number =>
  self.findIndex((item) => Object.is(item, value) || item === value);

export const arrayMethods = table<unknown[]>({
  at: (vm, a, [i]) => (i === UNKNOWN ? UNKNOWN : a.at(integer(vm, i))),
  map: (vm, a, [fn]) => vm.array(a.map((item, i) => each(vm, fn, item, i, a))),
  filter: (vm, a, [fn]) => vm.array(a.filter((item, i) => truthy(each(vm, fn, item, i, a)))),
  forEach(vm, a, [fn]) {
    a.forEach((item, i) => {
      each(vm, fn, item, i, a);
    });
  },
  flatMap: (vm, a, [fn]) =>
    flat(
      vm,
      a.map((item, i) => each(vm, fn, item, i, a)),
      1,
    ),
  find: (vm, a, [fn]) => a[find(vm, a, fn)],
  findIndex: (vm, a, [fn]) => find(vm, a, fn),
  findLast: (vm, a, [fn]) => a[find(vm, a, fn, true)],
  findLastIndex: (vm, a, [fn]) => find(vm, a, fn, true),
  some: (vm, a, [fn]) => decide(vm, a, fn, true),
  every: (vm, a, [fn]) => decide(vm, a, fn, false),
  reduce: (vm, a, args) => reduce(vm, a, args, false),
  reduceRight: (vm, a, args) => reduce(vm, a, args, true),
  sort: (vm, a, [fn]) => overwrite(vm, a, sort(vm, a, fn)),
  toSorted: (vm, a, [fn]) => sort(vm, a, fn),
  reverse: (vm, a) => overwrite(vm, a, vm.array(a.toReversed())),
  toReversed: (vm, a) => vm.array(a.toReversed()),
  slice: (vm, a, args) =>
    args.includes(UNKNOWN)
      ? UNKNOWN
      : vm.array(a.slice(integer(vm, args[0]), optional(vm, args[1]))),
  concat(vm, a, args) {
    vm.reserve(
      a.length + args.reduce((sum: number, x) => sum + (Array.isArray(x) ? x.length : 1), 0),
      "array",
    );
    return a.concat(...args.map((x) => (Array.isArray(x) ? x : [x])));
  },
  join: (vm, a, [separator]) =>
    a.includes(UNKNOWN) || separator === UNKNOWN
      ? UNKNOWN
      : vm.join(a, separator === undefined ? "," : vm.text(separator)),
  includes(vm, a, [x]) {
    chargeScan(vm, a, x);
    return cannotFind(vm, a, x) ? UNKNOWN : identical(a, x) >= 0;
  },
  indexOf(vm, a, [x]) {
    chargeScan(vm, a, x);
    return cannotFind(vm, a, x) ? UNKNOWN : a.indexOf(x);
  },
  lastIndexOf(vm, a, [x]) {
    chargeScan(vm, a, x);
    return cannotFind(vm, a, x) ? UNKNOWN : a.lastIndexOf(x);
  },
  flat: (vm, a, [depth]) => flat(vm, a, Math.min(integer(vm, depth, 1), 64)),
  entries: (vm, a) => vm.array(a.map((item, i) => [i, item])),
  keys: (vm, a) => vm.array(a.map((_, i) => i)),
  values: (vm, a) => vm.array([...a]),
  with(vm, a, [i, value]) {
    const copy = vm.array([...a]);
    vm.set(copy, i, value);
    return copy;
  },
  push(vm, a, args) {
    vm.writable(a);
    if (a.length + args.length > LIMITS.arrayLength) vm.reserve(a.length + args.length, "array");
    for (const value of args) a.push(value);
    return a.length;
  },
  pop(vm, a) {
    vm.writable(a);
    return a.pop();
  },
  shift(vm, a) {
    vm.writable(a);
    vm.charge(a.length / 8);
    return a.shift();
  },
  unshift: (vm, a, args) => overwrite(vm, a, vm.array([...args, ...a])).length,
  splice(vm, a, args) {
    const { kept, removed } = splice(vm, a, args);
    overwrite(vm, a, kept);
    return removed;
  },
  toSpliced: (vm, a, args) => splice(vm, a, args).kept,
  fill(vm, a, [value, from, to]) {
    vm.charge(a.length);
    vm.writable(a);
    return a.fill(value, integer(vm, from), optional(vm, to));
  },
  toString: (vm: Interpreter, a: unknown[]) => vm.join(a, ","),
});
