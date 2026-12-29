import { chartFields, chartNumber, type RowKey, rowKey } from "@eevee/genui";

export type PlotRow = {
  name: string;
  id?: RowKey;
  values: (number | undefined)[];
  horizontal?: number;
  index: number;
};
type Row = Record<string, unknown>;

export function plotData(props: Row) {
  const data: Row[] = Array.isArray(props.data) ? props.data : [];
  const { series, headings, selectBy, separate, x, clock } = chartFields(data, props);
  const rows = data.map((row, index): PlotRow => {
    const column = rowKey(row, x);
    const id = rowKey(row, selectBy);
    const name = separate ? `${id} · ${props.xLabel ?? x}: ${column}` : String(column ?? "—");
    return {
      index,
      name,
      id,
      horizontal: typeof column === "number" ? column : undefined,
      values: series.map((s) => chartNumber(row[s.key], clock)),
    };
  });
  return { rows, headings, clock, series };
}

export function extent(values: readonly (number | null | undefined)[], includeZero = false) {
  let min = includeZero ? 0 : Infinity;
  let max = includeZero ? 0 : -Infinity;
  for (const n of values)
    if (typeof n === "number" && Number.isFinite(n)) {
      min = Math.min(min, n);
      max = Math.max(max, n);
    }
  if (!Number.isFinite(min)) return { min: 0, max: 1 };
  if (min === max) {
    const gap = Math.abs(min) * 0.1 || 1;
    return includeZero ? { min: 0, max: 1 } : { min: min - gap, max: max + gap };
  }
  return { min, max };
}

export function fraction(value: number, min: number, max: number) {
  if (max === min) return 0.5;
  const span = max - min;
  return Number.isFinite(span) ? (value - min) / span : (value / 2 - min / 2) / (max / 2 - min / 2);
}

export function linePath(
  values: readonly (number | null | undefined)[],
  x: (i: number) => number,
  y: (value: number) => number,
) {
  let pen = "M";
  let path = "";
  values.forEach((n, i) => {
    if (typeof n !== "number" || !Number.isFinite(n)) {
      pen = "M";
      return;
    }
    path += `${pen}${x(i)} ${y(n)}`;
    pen = "L";
  });
  return path;
}

export function pieSections(rows: PlotRow[]) {
  const positive = rows.map((row) => Math.max(0, row.values[0] ?? 0));
  const largest = Math.max(...positive, 1);
  const total = positive.reduce((sum, value) => sum + value / largest, 0);
  let offset = 0;
  return positive.map((n, index) => {
    const size = total ? n / largest / total : 0;
    const start = offset;
    offset += size;
    return { index, start, size };
  });
}
