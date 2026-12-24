import type { Interpreter } from "../interpreter.ts";

export type Method<T> = (vm: Interpreter, self: T, args: unknown[]) => unknown;

export const table = <T>(methods: Record<string, Method<T>>) => new Map(Object.entries(methods));

export const optional = (vm: Interpreter, value: unknown): number | undefined =>
  value === undefined ? undefined : vm.number(value);

export const integer = (vm: Interpreter, value: unknown, fallback = 0): number => {
  const number = value === undefined ? fallback : Math.trunc(vm.number(value));
  return Number.isNaN(number) ? 0 : number;
};
