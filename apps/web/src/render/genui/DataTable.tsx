import {
  chartFields,
  chartNumber,
  durationText,
  isViewNode,
  type RowKey,
  rowKey,
  type ViewNode,
  withUnit,
} from "@eevee/genui";
import { Check, Circle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { Button, IconButton } from "../../ui/index.ts";
import { labels } from "../labels.ts";

type Element = Exclude<ViewNode, string>;
type Column = { key: string; label: string; unit?: string; chart?: boolean };
type Row = Record<string, unknown>;

function columnsOf(columns: unknown): Column[] {
  if (!Array.isArray(columns)) return [];
  return columns.map((column) =>
    typeof column === "string"
      ? { key: column, label: column }
      : { key: column.key, label: column.label ?? column.key, unit: column.unit },
  );
}

export function DataTable({
  node,
  render,
}: {
  node: Element;
  render: (child: ViewNode) => ReactNode;
}) {
  const [sort, setSort] = useState<{ key: string; descending: boolean }>();
  const t = labels[useLocale()];
  const p = node.props;
  const chart = node.tag === "Chart";
  const items = chart ? p.data : p.rows;
  const rows: Row[] = Array.isArray(items) ? items : [];
  const { series, headings, clock, x, selectBy } = chartFields(rows, p);
  const columns = chart
    ? [
        { key: x, label: String(p.xLabel ?? x) },
        ...series.map(({ key, label }, i) => ({
          key,
          label: headings[i] ?? label,
          unit: String(p.unit ?? ""),
          chart: true,
        })),
      ]
    : columnsOf(p.columns);
  const { onSelect, selected } = p;
  const chosen = (id: RowKey) =>
    Array.isArray(selected) ? selected.includes(id) : selected === id;
  function choose(id: RowKey) {
    if (typeof onSelect !== "function") return;
    if (!Array.isArray(selected)) return onSelect(id);
    onSelect(chosen(id) ? selected.filter((value) => value !== id) : [...selected, id]);
  }
  const display = (value: unknown, column: Column) => {
    if (isViewNode(value)) return render(value);
    if (column.chart && clock) {
      const seconds = chartNumber(value, true);
      if (seconds !== undefined) return durationText(seconds, column.unit);
    }
    if (typeof value === "number") return withUnit(String(value), column.unit);
    return typeof value === "string" ? value : "—";
  };
  const sorted = !sort
    ? rows
    : rows.toSorted((a, b) => {
        const left = rowKey(a, sort.key) ?? "";
        const right = rowKey(b, sort.key) ?? "";
        return (
          (sort.descending ? -1 : 1) *
          String(left).localeCompare(String(right), undefined, { numeric: true })
        );
      });
  function row(item: Row, index: number) {
    const id = rowKey(item, chart ? selectBy : "id");
    const active = id !== undefined && chosen(id);
    return (
      <tr key={index} data-selected={active}>
        {typeof onSelect === "function" && (
          <td>
            {id !== undefined && (
              <IconButton
                size="sm"
                aria-pressed={active}
                aria-label={`${t.selected}: ${id}`}
                onClick={() => choose(id)}
              >
                {active ? <Check size={14} /> : <Circle size={12} />}
              </IconButton>
            )}
          </td>
        )}
        {columns.map((column) => (
          <td key={column.key}>{display(item[column.key], column)}</td>
        ))}
      </tr>
    );
  }
  return (
    <div className="md-table">
      <table>
        {chart && <caption>{String(p.title)}</caption>}
        <thead>
          <tr>
            {typeof onSelect === "function" && <th aria-label={t.selected} />}
            {columns.map(({ key, label }) => (
              <th
                key={key}
                aria-sort={
                  sort?.key === key ? (sort.descending ? "descending" : "ascending") : undefined
                }
              >
                {p.sortable ? (
                  <Button
                    size="sm"
                    onClick={() =>
                      setSort({ key, descending: sort?.key === key && !sort.descending })
                    }
                  >
                    <span>{label}</span>
                  </Button>
                ) : (
                  label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{sorted.map(row)}</tbody>
      </table>
    </div>
  );
}
