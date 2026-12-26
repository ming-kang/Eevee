import type { RowKey } from "@eevee/genui";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight } from "lucide-react";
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

/** What handles its own clicks: controls and images in a cell, a chart to pick from, and the row itself. */
const OWN_CLICKS =
  "a, input, select, textarea, label, summary, button:not([data-row-pick]), .genui-image-frame, [data-selectable]";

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
    (Array.isArray(selected) ? selected : [selected]).filter(
      (id) => typeof id === "string" || typeof id === "number",
    ),
  );
  const ids = rows.map(rowId).filter((id) => id !== undefined);
  const all = ids.length > 0 && ids.every((id) => picks.has(id));
  return {
    many,
    /** Nothing stays selected: picking a row opens it. */
    leads: onSelect !== undefined && selected === undefined,
    picks,
    all,
    some: ids.some((id) => picks.has(id)),
    pick(id: RowKey) {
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
  const { many, leads, picks, all, some, pick, pickAll } = useSelection(props);
  const lead = leads && <ChevronRight className="genui-lead" aria-hidden="true" />;
  const heads = useMemo(() => tableColumns({ columns, rows, sortable }), [columns, rows, sortable]);
  const sorted = useMemo(() => sortRows(rows, order, locale), [rows, order, locale]);
  const { rows: shown, more } = useFirstRows(sorted);
  const opened = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rows that were opened are replaced.
  useEffect(() => {
    if (!opened.current) return;
    opened.current = false;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== frame.current) return;
    const next = frame.current?.querySelector<HTMLElement>("[data-row-pick], tr[tabindex]");
    (next ?? frame.current)?.focus({ preventScroll: true });
  }, [rows]);
  if (!rows.length) return <p className="genui-empty">{t("No data")}</p>;

  const show = (cell: ReactNode, unit?: string) => {
    if (isBlank(cell)) return "—";
    return typeof cell === "number" && unit ? quantity(cell, unit) : cell;
  };
  const keys = rowKeys(shown);
  const firstKey = heads[0]?.key ?? "";
  const region = scrolls
    ? { tabIndex: 0, role: "region", "aria-label": t("Table, scrolls sideways") }
    : leads
      ? { tabIndex: -1 }
      : {};

  function choose(id: RowKey) {
    opened.current = leads;
    pick(id);
  }

  function rowProps(item: TableRow) {
    const id = rowId(item);
    if (!onSelect || id === undefined) return { choose: undefined, row: {} };
    const picked = picks.has(id);
    const byRow = !many && !isPlain(item[firstKey]);
    return {
      choose: () => choose(id),
      row: {
        "data-selectable": true,
        "data-selected": picked || undefined,
        onClick: (event: MouseEvent) => {
          if (!(event.target instanceof Element)) return;
          if (event.target.closest(OWN_CLICKS) === event.currentTarget) choose(id);
        },
        ...(byRow && {
          ...(!leads && { "aria-selected": picked }),
          tabIndex: 0,
          onKeyDown: (event: KeyboardEvent) => {
            if (event.target !== event.currentTarget) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            choose(id);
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
                        <button
                          type="button"
                          data-row-pick=""
                          aria-pressed={leads ? undefined : picked}
                        >
                          {show(first, unit)}
                          {lead}
                        </button>
                      ) : (
                        <>
                          {show(item[key], unit)}
                          {column === 0 && choose && lead}
                        </>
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
