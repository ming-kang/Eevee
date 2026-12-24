import { arrayMethods } from "../../src/builtins/array.ts";
import { globals } from "../../src/builtins/globals.ts";
import { numberMethods, stringMethods } from "../../src/builtins/text.ts";
import { GenuiError } from "../../src/errors.ts";
import { Interpreter } from "../../src/interpreter.ts";
import { ERROR_STEPS, LIMITS } from "../../src/limits.ts";
import { Builtin, Namespace, record } from "../../src/values.ts";

export interface Finding {
  name: string;
  ms: number;
  calls: number;
  refund: boolean;
}

const big = "a".repeat(LIMITS.stringLength);
const nearly = `${"a".repeat(LIMITS.stringLength - 1)}b`;
const wide = Object.assign(
  record(),
  Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, i])),
);
const EXTREMES: unknown[] = [
  undefined,
  0,
  -1,
  36,
  -1e12,
  Infinity,
  -Infinity,
  NaN,
  "",
  "a",
  nearly,
  "2027-01-06",
];
const TEXTS = [
  big,
  "",
  " ".repeat(LIMITS.stringLength),
  "é".repeat(LIMITS.stringLength),
  "ab".repeat(5_000),
  "\u0000".repeat(LIMITS.stringLength),
];
const NUMBERS = [5e-324, 1.7e308, -1 / 3, NaN, Infinity];
const identity = new Builtin("identity", (_vm, [x]) => x);
const ARRAYS = () => [
  Array.from({ length: LIMITS.arrayLength }, () => nearly),
  Array.from({ length: LIMITS.arrayLength }, (_, i) => i / 3),
  Array.from({ length: LIMITS.arrayLength }, () => null),
  [],
];

// A tenth of a render's budget finds the same faults in a tenth of the time.
const STEPS = LIMITS.renderSteps / 10;

export function scan(capMs: number): Finding[] {
  const found: Finding[] = [];
  const attack = (name: string, call: (vm: Interpreter) => unknown) => {
    const vm = new Interpreter("", () => {});
    vm.steps = STEPS;
    let calls = 0;
    let refund = false;
    const start = performance.now();
    while (performance.now() - start < capMs) {
      const before = vm.steps;
      vm.depth = 0;
      try {
        vm.charge(3);
        call(vm);
      } catch (error) {
        if (vm.steps < 0 || !(error instanceof GenuiError) || error.phase === "budget") break;
        vm.steps -= ERROR_STEPS;
      }
      calls += 1;
      if (!(vm.steps < before)) {
        refund = true;
        break;
      }
    }
    found.push({ name, ms: performance.now() - start, calls, refund });
  };
  const argumentLists = [
    ...EXTREMES.map((x) => [x]),
    ...["", big, -1e12, Infinity].flatMap((x) => [
      ["2027-01-06", x],
      ["a", x],
      [1, x],
    ]),
    [identity],
    [0, 0, big],
  ];
  const label = (args: unknown[]) =>
    args
      .map((x) =>
        typeof x === "string" ? `text${x.length}` : x instanceof Builtin ? "fn" : String(x),
      )
      .join();
  for (const args of argumentLists) {
    for (const [name, method] of stringMethods)
      for (const [i, self] of TEXTS.entries())
        attack(`text${i}.${name}(${label(args)})`, (vm) => method(vm, self, args));
    for (const [name, method] of numberMethods)
      for (const self of NUMBERS)
        attack(`${self}.${name}(${label(args)})`, (vm) => method(vm, self, args));
    for (const [name, method] of arrayMethods)
      for (const [i, self] of ARRAYS().entries())
        attack(`array${i}.${name}(${label(args)})`, (vm) => method(vm, self, args));
    for (const [name, value] of globals)
      if (value instanceof Builtin) attack(`${name}(${label(args)})`, (vm) => value.run(vm, args));
  }
  const inputs = [...ARRAYS(), wide, record(), big, nearly, 5e-324];
  for (const space of globals.values()) {
    if (!(space instanceof Namespace || space instanceof Builtin)) continue;
    for (const [name, member] of space.members) {
      if (!(member instanceof Builtin)) continue;
      inputs.forEach((input, i) => {
        for (const rest of [[], [identity], [nearly], [wide], [big, big]])
          attack(
            `${space.name}.${name}(input${i},${label(rest.filter((x) => x !== wide))})`,
            (vm) => member.run(vm, [name === "assign" ? record() : input, ...rest, input]),
          );
      });
    }
  }
  return found;
}
