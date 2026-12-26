import type { Clash } from "./catalog.ts";
import { UNKNOWN } from "./values.ts";

export type RowKey = string | number;

const MOST_SERIES = 4;

const isKey = (value: unknown): value is RowKey =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

const valueAt = (row: unknown, x: unknown): unknown =>
  typeof row === "object" && row !== null && typeof x === "string" && Object.hasOwn(row, x)
    ? (row as Record<string, unknown>)[x]
    : undefined;

/** What a selection calls a row: its own value under a name, so 2 and "2" are different rows. */
export function rowKey(row: unknown, x: unknown): RowKey | undefined {
  const value = valueAt(row, x);
  return isKey(value) ? value : undefined;
}

/** The series a chart draws. */
export function chartSeries(type: unknown, y: unknown): { key: string; label: string }[] {
  const entries: unknown[] = Array.isArray(y) ? y : [y];
  return entries.slice(0, type === "pie" ? 1 : MOST_SERIES).map((entry) => {
    if (typeof entry !== "object" || entry === null)
      return { key: String(entry), label: String(entry) };
    const { key, label } = entry as { key?: unknown; label?: unknown };
    return { key: String(key), label: String(label ?? key) };
  });
}

/** The place of the selected row, if exactly one row has that key. */
export function selectedRow(
  rows: readonly unknown[],
  x: unknown,
  selected: unknown,
): number | undefined {
  if (!isKey(selected)) return undefined;
  const at = rows.findIndex((row) => rowKey(row, x) === selected);
  const last = rows.findLastIndex((row) => rowKey(row, x) === selected);
  return at >= 0 && at === last ? at : undefined;
}

/** Why the rows of a chart can't be told apart by their x values. */
export function chartKeyProblem(
  rows: readonly unknown[],
  x: string,
  clash: Clash,
): string | undefined {
  const seen = new Set<RowKey>();
  for (const [index, row] of rows.entries()) {
    if (valueAt(row, x) === UNKNOWN) continue;
    const key = rowKey(row, x);
    if (key === undefined)
      return `item ${index + 1} needs text or a number in ${JSON.stringify(x)} to be selected`;
    const name = JSON.stringify(key);
    if (seen.has(key) && clash(name))
      return `${JSON.stringify(x)} has ${name.slice(0, 40)} twice, so a selection can't tell the rows apart; make each value different`;
    seen.add(key);
  }
  return undefined;
}
