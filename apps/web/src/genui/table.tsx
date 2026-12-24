import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n.tsx";
import { useFirstRows } from "./first-rows.tsx";
import type { GenuiProps, TableRow } from "./props.ts";
import {
  isBlank,
  isPlain,
  rowId,
  rowKeys,
  sortRows,
  type TableOrder,
  tableColumns,
} from "./table-data.ts";
import { useFormat } from "./use-format.ts";

function useScrolls() {
  const frame = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      setScrolls(element.scrollWidth > element.clientWidth + 1),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { frame, scrolls };
}

function useSelection({ rows, selected, onSelect }: GenuiProps<"Table">) {
  const many = Array.isArray(selected) && onSelect !== undefined;
  const picks = new Set(
    (Array.isArray(selected) ? selected : [selected]).filter((id) => typeof id === "string"),
  );
  const ids = rows.map(rowId).filter((id) => id !== undefined);
  const all = ids.length > 0 && ids.every((id) => picks.has(id));
  return {
    many,
    picks,
    all,
    some: ids.some((id) => picks.has(id)),
    pick(id: string) {
      if (!many) return onSelect?.(id);
      onSelect?.(picks.has(id) ? [...picks].filter((item) => item !== id) : [...picks, id]);
    },
    pickAll: () =>
      onSelect?.(
        all ? [...picks].filter((id) => !ids.includes(id)) : [...new Set([...picks, ...ids])],
      ),
  };
}

export function Table(props: GenuiProps<"Table">) {
  const { columns, rows, sortable, onSelect } = props;
  const { t, locale } = useI18n();
  const { quantity } = useFormat();
  const { frame, scrolls } = useScrolls();
  const [order, setOrder] = useState<TableOrder>();
  const { many, picks, all, some, pick, pickAll } = useSelection(props);
  const heads = useMemo(() => tableColumns({ columns, rows, sortable }), [columns, rows, sortable]);
  const sorted = useMemo(() => sortRows(rows, order, locale), [rows, order, locale]);
  const { rows: shown, more } = useFirstRows(sorted);
  if (!rows.length) return <p className="genui-empty">{t("No data")}</p>;

  const show = (cell: ReactNode, unit?: string) => {
    if (isBlank(cell)) return "—";
    return typeof cell === "number" && unit ? quantity(cell, unit) : cell;
  };
  const keys = rowKeys(shown);
  const firstKey = heads[0]?.key ?? "";
  const region = scrolls
    ? { tabIndex: 0, role: "region", "aria-label": t("Table, scrolls sideways") }
    : {};

  function rowProps(item: TableRow) {
    const id = rowId(item);
    if (!onSelect || id === undefined) return { choose: undefined, row: {} };
    const picked = picks.has(id);
    const byRow = !many && !isPlain(item[firstKey]);
    return {
      choose: () => pick(id),
      row: {
        "data-selectable": true,
        "data-selected": picked || undefined,
        onClick: (event: MouseEvent) => {
          const control =
            event.target instanceof Element &&
            event.target.closest("a, input, label, button:not([data-row-pick])");
          if (!control) pick(id);
        },
        ...(byRow && {
          "aria-selected": picked,
          tabIndex: 0,
          onKeyDown: (event: KeyboardEvent) => {
            if (event.target !== event.currentTarget) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            pick(id);
          },
        }),
      },
    };
  }

  return (
    <div className="genui-rows">
      <div
        className="genui-table scroll"
        ref={frame}
        data-scrolls={scrolls || undefined}
        {...region}
      >
        <table>
          <thead>
            <tr>
              {many && (
                <th scope="col" className="genui-pick">
                  <label>
                    <input
                      type="checkbox"
                      aria-label={t("Select all")}
                      checked={all}
                      ref={(input) => {
                        if (input) input.indeterminate = some && !all;
                      }}
                      onChange={pickAll}
                    />
                  </label>
                </th>
              )}
              {heads.map(({ key, name, number, sorts }) => {
                const sort = order?.key === key ? order : undefined;
                const Icon = sort ? (sort.down ? ArrowDown : ArrowUp) : ArrowUpDown;
                return (
                  <th
                    key={key}
                    scope="col"
                    data-number={number || undefined}
                    aria-sort={sort ? (sort.down ? "descending" : "ascending") : undefined}
                  >
                    {sorts ? (
                      <button
                        type="button"
                        onClick={() => setOrder({ key, down: sort ? !sort.down : number })}
                      >
                        {name}
                        <Icon aria-hidden="true" />
                      </button>
                    ) : (
                      name
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((item, index) => {
              const id = rowId(item);
              const picked = id !== undefined && picks.has(id);
              const first = item[firstKey];
              const { choose, row } = rowProps(item);
              return (
                <tr key={keys[index]} {...row}>
                  {many && (
                    <td className="genui-pick">
                      {id !== undefined && (
                        <label>
                          <input
                            type="checkbox"
                            aria-label={t("Select {name}", { name: isPlain(first) ? first : id })}
                            checked={picked}
                            onChange={choose}
                          />
                        </label>
                      )}
                    </td>
                  )}
                  {heads.map(({ key, unit, number, width }, column) => (
                    <td key={key} data-number={number || undefined} data-width={width}>
                      {column === 0 && choose && !many && isPlain(first) ? (
                        <button type="button" data-row-pick="" aria-pressed={picked}>
                          {show(first, unit)}
                        </button>
                      ) : (
                        show(item[key], unit)
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {more}
    </div>
  );
}
