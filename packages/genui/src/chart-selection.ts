import type { Clash } from "./catalog.ts";
import { isDurationUnit } from "./units.ts";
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

const ELAPSED = /^(\d{1,9}):([0-5]\d)(?::([0-5]\d))?(?:\.(\d{1,3}))?$/;

export function chartNumber(value: unknown, duration: boolean): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!duration || typeof value !== "string") return;
  const match = ELAPSED.exec(value);
  if (!match) return;
  const [, head, middle, last, fraction] = match;
  const pair = Number(head) * 60 + Number(middle);
  return (
    (last === undefined ? pair : pair * 60 + Number(last)) +
    (fraction ? Number(fraction.padEnd(3, "0")) / 1000 : 0)
  );
}

export function usesDuration(
  data: readonly unknown[],
  series: readonly { key: string }[],
  format: unknown,
  unit: unknown,
) {
  if (format != null || unit != null) return format === "duration" || isDurationUnit(unit);
  let elapsed = false;
  for (const { key } of series) {
    // Another series on the same chart could still be times of day.
    let hasValues = false;
    let pastClock = false;
    for (const row of data) {
      const value = valueAt(row, key);
      if (value == null || value === UNKNOWN) continue;
      const parts = typeof value === "string" && ELAPSED.exec(value);
      if (!parts) return false;
      hasValues = true;
      if (Number(parts[1]) >= 24) pastClock = true;
    }
    if (hasValues && !pastClock) return false;
    elapsed ||= pastClock;
  }
  return elapsed;
}

export function chartFields(data: readonly unknown[], props: Readonly<Record<string, unknown>>) {
  const x = String(props.x);
  const selectBy = String(props.selectBy ?? x);
  const series = chartSeries(props.type, props.y);
  const clock = usesDuration(data, series, props.format, props.unit);
  const headings = series.map(({ label }) =>
    series.length === 1 && typeof props.yLabel === "string" ? props.yLabel : label,
  );
  return { x, selectBy, separate: selectBy !== x, series, clock, headings };
}

export function chartValueProblem(
  data: readonly unknown[],
  type: unknown,
  y: unknown,
  format: unknown,
  unit: unknown,
) {
  const series = chartSeries(type, y);
  const duration = usesDuration(data, series, format, unit);
  for (const [index, row] of data.entries()) {
    for (const { key } of series) {
      const value = valueAt(row, key);
      if (value == null || value === UNKNOWN || chartNumber(value, duration) !== undefined)
        continue;
      const at = `item ${index + 1} in ${JSON.stringify(key.slice(0, 40))}`;
      if (typeof value === "string" && value.includes(":"))
        return `${at} needs seconds, m:ss or h:mm:ss with format="duration" and no unit for elapsed time. Use x for a time of day`;
      return `${at} needs a number or null. Put the unit on the chart`;
    }
  }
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

export function scatterProblem(rows: readonly unknown[], x: string) {
  for (const [index, row] of rows.entries()) {
    const value = valueAt(row, x);
    if (value !== UNKNOWN && !Number.isFinite(value))
      return `item ${index + 1} needs a finite number in ${JSON.stringify(x.slice(0, 40))} for the scatter plot's horizontal axis`;
  }
}

/** Why the rows of a chart can't be told apart by their selection keys. */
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
      return `${JSON.stringify(x)} has ${name.slice(0, 40)} twice, so a selection can't tell the rows apart. Use a unique field for selectBy`;
    seen.add(key);
  }
  return undefined;
}
