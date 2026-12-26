import { type RowKey, rowKey } from "@eevee/genui";
import { isValidElement, type ReactNode } from "react";
import { textWidth } from "./format.ts";
import type { GenuiProps, TableRow } from "./props.ts";

export type TableColumn = {
  readonly key: string;
  readonly name: string;
  readonly unit?: string;
  readonly number: boolean;
  readonly sorts: boolean;
  readonly width: "short" | "medium" | "long";
};
export type TableOrder = { readonly key: string; readonly down: boolean };

const SHORT_EM = 7.5;
const MEDIUM_EM = 17;

export const isPlain = (cell: ReactNode): cell is string | number =>
  typeof cell === "string" || typeof cell === "number";
/** An id written as an element is only a cell; it doesn't name the row. */
export const rowId = (row: TableRow) => rowKey(row, "id");

function cellText(cell: ReactNode): string {
  if (isPlain(cell)) return String(cell);
  if (Array.isArray(cell)) return cell.map(cellText).join("");
  return isValidElement<{ children?: ReactNode }>(cell) ? cellText(cell.props.children) : "";
}
export const isBlank = (cell: ReactNode) => cell === undefined || cell === null || cell === "";

export function tableColumns({
  columns,
  rows,
  sortable,
}: Pick<GenuiProps<"Table">, "columns" | "rows" | "sortable">): TableColumn[] {
  return columns.map((column) => {
    const { key, label, unit } =
      typeof column === "object" ? column : { key: String(column), label: undefined };
    const cells = rows.map((row) => row[key]).filter((cell) => !isBlank(cell));
    const widest = Math.max(0, ...cells.map((cell) => textWidth(cellText(cell), 1)));
    return {
      key,
      name: label ?? key,
      unit,
      number: cells.length > 0 && cells.every((cell) => typeof cell === "number"),
      sorts: sortable === true && cells.every(isPlain),
      width: widest > MEDIUM_EM ? "long" : widest > SHORT_EM ? "medium" : "short",
    };
  });
}

export function sortRows(
  rows: readonly TableRow[],
  order: TableOrder | undefined,
  locale: string,
): readonly TableRow[] {
  if (!order) return rows;
  const { compare } = new Intl.Collator(locale, { numeric: true });
  return rows.toSorted((left, right) => {
    const [a, b] = [left[order.key], right[order.key]];
    if (isBlank(a) || isBlank(b)) return Number(isBlank(a)) - Number(isBlank(b));
    const by =
      typeof a === "number" && typeof b === "number" ? a - b : compare(String(a), String(b));
    return order.down ? -by : by;
  });
}

export function rowKeys(rows: readonly TableRow[]): string[] {
  const used = new Set<RowKey>();
  return rows.map((row, index) => {
    const id = rowId(row);
    if (id === undefined || used.has(id)) return `row:${index}`;
    used.add(id);
    return `id:${JSON.stringify(id)}`;
  });
}
