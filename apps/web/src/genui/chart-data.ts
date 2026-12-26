import { type ChartKey, chartKey } from "@eevee/genui";
import { textWidth } from "./format.ts";
import type { ChartRow, GenuiProps } from "./props.ts";

export type Series = { readonly key: string; readonly label: string };
export type ChartBox = { readonly width: number; readonly text: number };

const MOST_SERIES = 4;
const BAR_VALUE_ROOM = 40;

export function chartSeries({ type, y }: Pick<GenuiProps<"Chart">, "type" | "y">): Series[] {
  const entries = Array.isArray(y) ? y : [y];
  return entries.slice(0, type === "pie" ? 1 : MOST_SERIES).map((entry) => {
    if (typeof entry !== "object") return { key: String(entry), label: String(entry) };
    return { key: entry.key, label: entry.label ?? entry.key };
  });
}

export function numberAt(row: ChartRow | undefined, key: string): number | undefined {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function nameAt(row: ChartRow, key: string): string {
  const name = row[key];
  return typeof name === "string" || typeof name === "number" ? String(name) : "";
}

export type ChartPoint = {
  readonly key: ChartKey | undefined;
  readonly name: string;
  readonly values: readonly (number | undefined)[];
};

export const chartPoints = (
  data: readonly ChartRow[],
  x: string,
  series: readonly Series[],
): ChartPoint[] =>
  data.map((row) => ({
    key: chartKey(row, x),
    name: nameAt(row, x),
    values: series.map(({ key }) => numberAt(row, key)),
  }));

/**
 * The names that fit under their points, moved in from the edges where needed. The selected one is
 * always written, in place of any it would run into.
 */
export function nameSpots(
  names: readonly string[],
  {
    left,
    right,
    width,
    text,
    chosen,
  }: { left: number; right: number; width: number; text: number; chosen?: number },
): { index: number; x: number }[] {
  const band = (right - left) / names.length;
  const spots = names.map((name, index) => {
    // The selected name is bold.
    const half = (textWidth(name, text) * (index === chosen ? 1.1 : 1)) / 2;
    const middle = left + band * (index + 0.5);
    return { index, half, x: Math.max(half, Math.min(width - half, middle)) };
  });
  const widest = largest(names.map((name) => textWidth(name, text)));
  const stride = Math.max(1, Math.ceil((widest + 8) / band));
  const kept = spots.filter(({ index }) => index === chosen);
  for (const spot of spots)
    if (
      spot.index % stride === 0 &&
      kept.every(({ x, half }) => Math.abs(x - spot.x) >= half + spot.half + 6)
    )
      kept.push(spot);
  return kept.sort((a, b) => a.index - b.index).map(({ index, x }) => ({ index, x }));
}

export const largest = (values: readonly number[]) =>
  values.reduce((most, value) => Math.max(most, value), Number.NEGATIVE_INFINITY);
export const smallest = (values: readonly number[]) =>
  values.reduce((least, value) => Math.min(least, value), Number.POSITIVE_INFINITY);

/** One positive series turns into rows when its names would not fit under upright bars. */
export function liesFlat(
  { type, series }: { readonly type: string; readonly series: number },
  names: readonly string[],
  known: readonly number[],
  { width, text }: ChartBox,
) {
  return (
    type === "bar" &&
    series === 1 &&
    width > 0 &&
    known.every((value) => value >= 0) &&
    largest(names.map((name) => textWidth(name, text))) > (width - BAR_VALUE_ROOM) / names.length
  );
}

export function niceTicks(low: number, high: number, count = 4): number[] {
  const raw = (high - low || 1) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= raw) ?? 10) * magnitude;
  const first = Math.floor(low / step);
  const last = Math.max(first + 1, Math.ceil(high / step));
  return Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
}
