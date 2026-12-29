import { type chartFields, chartNumber, type RowKey, rowKey } from "@eevee/genui";
import type { Domain } from "./chart-domain.ts";
import { textWidth } from "./format.ts";
import type { DataRow } from "./props.ts";

export type Series = { readonly key: string; readonly label: string };
export type ChartBox = { readonly width: number; readonly text: number };

const BAR_VALUE_ROOM = 40;
const MARK_RADIUS = 12;

export function nameAt(row: DataRow, key: string): string {
  const name = row[key];
  return typeof name === "string" || typeof name === "number" ? String(name) : "";
}

export type ChartPoint = {
  readonly key: RowKey | undefined;
  readonly selection?: RowKey;
  readonly name: string;
  readonly values: readonly (number | undefined)[];
};

export const chartPoints = (
  data: readonly DataRow[],
  { x, series, clock, selectBy, separate }: ReturnType<typeof chartFields>,
  xLabel?: string,
): ChartPoint[] =>
  data.map((row) => {
    const horizontal = nameAt(row, x);
    return {
      key: rowKey(row, x),
      selection: rowKey(row, selectBy),
      name: separate ? `${nameAt(row, selectBy)} · ${xLabel ?? x} ${horizontal}` : horizontal,
      values: series.map(({ key }) => chartNumber(row[key], clock)),
    };
  });

export function nameThatFits(name: string, width: number, size: number) {
  if (textWidth(name, size) <= width) return name;
  let label = "";
  let room = width - textWidth("…", size);
  for (const char of name) {
    room -= textWidth(char, size);
    if (room < 0) break;
    label += char;
  }
  return `${label}…`;
}

export function tipPosition(x: number, width: number) {
  const room = Math.max(0, width - 152);
  const offset = Math.max(0, Math.min(room, Math.min(x, width - x) + 10));
  const maxWidth = width - offset;
  return x > width / 2 ? { right: offset, maxWidth } : { left: offset, maxWidth };
}

export function pointScale({ line, labels: keys, values }: Domain, left: number, right: number) {
  const band = (right - left) / Math.max(1, keys.length);
  const first = values?.[0] ?? 0;
  const last = values?.at(-1) ?? 1;
  const middle = (index: number) =>
    values
      ? left + band / 2 + axisRatio(values[index] ?? first, first, last) * (right - left - band)
      : left + band * (index + 0.5);
  const at = (x: number) => {
    if (x < left) return -1;
    if (x > right) return keys.length;
    let low = 0;
    let high = keys.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (x < (middle(mid) + middle(mid + 1)) / 2) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const near = (
    x: number,
    y: number,
    points: readonly ChartPoint[],
    project: (value: number) => number,
  ) => {
    const column = at(x);
    if (!line || column < 0 || column >= points.length) return column;
    let best = column;
    let distance = MARK_RADIUS ** 2;
    for (let i = Math.max(0, at(x - MARK_RADIUS)); i < points.length; i++) {
      const dx = middle(i) - x;
      if (dx > MARK_RADIUS) break;
      for (const value of points[i]?.values ?? []) {
        if (value === undefined) continue;
        const squared = dx ** 2 + (project(value) - y) ** 2;
        if (squared >= distance) continue;
        distance = squared;
        best = i;
      }
    }
    return best;
  };
  const highlight = (index: number) => {
    const x = middle(index);
    const width = line
      ? Math.max(
          2,
          Math.min(
            band,
            44,
            index === 0 ? band : x - middle(index - 1),
            index === keys.length - 1 ? band : middle(index + 1) - x,
          ),
        )
      : band;
    return { x: x - width / 2, width };
  };
  return { band, middle, at, near, highlight };
}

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
    middle,
  }: {
    left: number;
    right: number;
    width: number;
    text: number;
    chosen?: number;
    middle?: (index: number) => number;
  },
): { index: number; x: number }[] {
  const band = (right - left) / names.length;
  const spots = names.map((name, index) => {
    // The selected name is bold.
    const half = (textWidth(name, text) * (index === chosen ? 1.1 : 1)) / 2;
    const center = middle ? middle(index) : left + band * (index + 0.5);
    return { index, half, x: Math.max(half, Math.min(width - half, center)) };
  });
  const widest = largest(names.map((name) => textWidth(name, text)));
  const stride = Math.max(1, Math.ceil((widest + 8) / band));
  const kept = spots.filter(({ index }) => index === chosen);
  const add = (spot: (typeof spots)[number] | undefined) => {
    if (spot && kept.every(({ x, half }) => Math.abs(x - spot.x) >= half + spot.half + 6))
      kept.push(spot);
  };
  add(spots[0]);
  add(spots.at(-1));
  for (const spot of spots) if (spot.index % stride === 0) add(spot);
  return kept.sort((a, b) => a.index - b.index).map(({ index, x }) => ({ index, x }));
}

export const largest = (values: readonly number[]) =>
  values.reduce((most, value) => Math.max(most, value), Number.NEGATIVE_INFINITY);
export const smallest = (values: readonly number[]) =>
  values.reduce((least, value) => Math.min(least, value), Number.POSITIVE_INFINITY);

export function pieShares(values: readonly (number | undefined)[]) {
  if (!values.every((value): value is number => value !== undefined && value >= 0)) return;
  const top = largest(values);
  if (!(top > 0)) return;
  const sum = values.reduce((total, amount) => total + amount / top, 0);
  return values.map((amount) => amount / top / sum);
}

export function shareText(share: number) {
  if (share > 0 && share < 0.01) return "<1%";
  if (share > 0.99 && share < 1) return ">99%";
  return `${Math.round(share * 100)}%`;
}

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

const TIME_STEPS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400,
];

export function niceTicks(low: number, high: number, count = 4, format?: "duration"): number[] {
  if (low === high) return niceTicks(Math.min(0, low), Math.max(0, high || 1), count, format);
  const ends = low < 0 && high > 0 ? [low, 0, high] : [low, high];
  const raw = (high - low) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const interval =
    format === "duration" && raw >= 1 ? TIME_STEPS.find((step) => step >= raw) : undefined;
  const step =
    interval ?? ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= raw) ?? 10) * magnitude;
  if (!step || !Number.isFinite(step)) return ends;
  const first = Math.floor(low / step);
  const last = Math.ceil(high / step);
  if (last <= first || last - first > count + 2) return ends;
  const ticks = Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(14)),
  );
  if (
    (ticks[0] ?? 0) > low ||
    (ticks.at(-1) ?? 0) < high ||
    ticks.some((n, i) => !Number.isFinite(n) || n <= (ticks[i - 1] ?? -Infinity))
  )
    return ends;
  return ticks;
}

export function scatterScale(points: readonly ChartPoint[], left: number, right: number) {
  const values = points.map(({ key }) => Number(key));
  const low = smallest(values);
  const high = largest(values);
  const ticks = low === high ? [low] : niceTicks(low, high);
  const inset = Math.min(10, (right - left) / 4);
  const position = (v: number) =>
    low === high
      ? (left + right) / 2
      : left +
        inset +
        axisRatio(v, ticks[0] ?? low, ticks.at(-1) ?? high) * (right - left - 2 * inset);
  const middle = (i: number) => position(values[i] ?? low);
  function near(
    x: number,
    y: number,
    items: readonly ChartPoint[],
    project: (value: number) => number,
  ) {
    let best = -1;
    let distance = Infinity;
    for (let i = 0; i < items.length; i++) {
      const dx = (x - middle(i)) ** 2;
      if (dx >= distance) continue;
      for (const value of items[i]?.values ?? []) {
        if (value === undefined) continue;
        const d = dx + (y - project(value)) ** 2;
        if (d < distance) {
          best = i;
          distance = d;
        }
      }
    }
    return best;
  }
  return { ticks, middle, near, tickAt: (i: number) => position(ticks[i] ?? low) };
}

export function chartTicks(type: string, known: readonly number[], format?: "duration") {
  const low = smallest(known);
  const high = largest(known);
  return type === "line" || type === "scatter"
    ? niceTicks(low, high, 4, format)
    : niceTicks(Math.min(0, low), Math.max(0, high), 4, format);
}

export function axisRatio(value: number, low: number, high: number) {
  if (!Number.isFinite(high - low)) return (value / 2 - low / 2) / (high / 2 - low / 2);
  return (value - low) / (high - low);
}

export function linePath(
  values: readonly (number | undefined | null)[],
  x: (index: number) => number,
  y: (value: number) => number,
) {
  return values
    .map((value, i) =>
      value == null ? "" : `${values[i - 1] == null ? "M" : "L"}${x(i)} ${y(value)}`,
    )
    .join("");
}

export function sparkGeometry(values: readonly (number | null)[], min?: number, max?: number) {
  const known = values.filter((n) => n !== null);
  if (!known.length) return;
  const low = min ?? smallest(known);
  const high = max ?? largest(known);
  const x = (i: number) => 2 + (96 * i) / (values.length - 1);
  const y = (n: number) => (low === high ? 12 : 22 - 20 * axisRatio(n, low, high));
  const dots = values.flatMap((n, i) =>
    n !== null && (i === values.length - 1 || (values[i - 1] == null && values[i + 1] == null))
      ? [{ x: x(i), y: y(n) }]
      : [],
  );
  return { d: linePath(values, x, y), dots };
}

export function tickFormat(
  ticks: readonly number[],
  compact: (value: number) => string,
  precise: (value: number) => string,
) {
  if (new Set(ticks.map(compact)).size === ticks.length) return compact;
  if (new Set(ticks.map(precise)).size === ticks.length) return precise;
  return String;
}
