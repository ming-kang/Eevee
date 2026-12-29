import { useMemo, useRef, useState } from "react";
import { useScrollMemory } from "../lib/scroll-memory.ts";
import { useLabels } from "../surfaces/files/labels.ts";
import { Button, EmptyState } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";
import { COLUMN_LIMIT, delimitedTable, ROW_LIMIT, type Sheet, type TableCursor } from "./tables.ts";

function Rows({ sheet, url }: { sheet: Sheet; url: string }) {
  const root = useRef<HTMLDivElement>(null);
  useScrollMemory(`${url}/${sheet.name}`, root);
  const t = usePreviewLabels();
  const { rows, name, columns } = sheet;
  const width = columns?.length ?? Math.max(0, ...rows.map((row) => row.cells.length));
  const indices = Array.from({ length: width }, (_, i) => i);
  if (!rows.length) return <EmptyState title={t.emptySheet} />;
  return (
    <div className="rich-grid panel-scroll" ref={root}>
      <table aria-label={name} data-rich-text="">
        <thead>
          <tr
            data-start={columns ? undefined : rows[0]?.start}
            data-end={columns ? undefined : rows[0]?.end}
          >
            <th scope="col">#</th>
            {indices.map((i) => (
              <th key={i} scope="col">
                {columns?.[i] ?? rows[0]?.cells[i]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(columns ? rows : rows.slice(1)).map(({ start, end, cells }) => (
            <tr
              key={start}
              data-start={columns ? undefined : start}
              data-end={columns ? undefined : end}
            >
              <th scope="row">{start}</th>
              {indices.map((i) => (
                <td key={i}>{cells[i]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TextTable({
  url,
  name,
  text,
  separator,
}: {
  url: string;
  name: string;
  text: string;
  separator: "," | "\t";
}) {
  const t = useLabels();
  const preview = usePreviewLabels();
  const [history, setHistory] = useState<TableCursor[]>([]);
  const cursor = history.at(-1);
  const sheet = useMemo(
    () => delimitedTable(name, text, separator, cursor),
    [name, text, separator, cursor],
  );
  const { rows, next, truncated } = sheet;
  return (
    <>
      <Rows key={history.length} sheet={sheet} url={`${url}/${history.length}`} />
      {truncated && (
        <div role="status" className="rich-note">
          {preview.columns(COLUMN_LIMIT)}
        </div>
      )}
      {(cursor || next) && (
        <div className="rich-controls">
          <Button size="sm" disabled={!cursor} onClick={() => setHistory(history.slice(0, -1))}>
            {t.prev}
          </Button>
          <span>
            {rows[1]?.start} – {rows.at(-1)?.end}
          </span>
          <Button size="sm" disabled={!next} onClick={() => next && setHistory([...history, next])}>
            {t.next}
          </Button>
        </div>
      )}
    </>
  );
}

export function DataTable({ sheets, url }: { sheets: Sheet[]; url: string }) {
  const t = usePreviewLabels();
  const [index, setIndex] = useState(0);
  const sheet = sheets[index];
  if (!sheet) return <EmptyState title={t.emptySheet} />;
  return (
    <>
      <Rows key={sheet.name} sheet={sheet} url={url} />
      {sheet.truncated && (
        <div role="status" className="rich-note">
          {t.truncated(ROW_LIMIT, COLUMN_LIMIT)}
        </div>
      )}
      {sheets.length > 1 && (
        <nav className="rich-sheets" aria-label={t.sheets}>
          {sheets.map(({ name }, i) => (
            <Button size="sm" key={name} aria-pressed={i === index} onClick={() => setIndex(i)}>
              {name}
            </Button>
          ))}
        </nav>
      )}
    </>
  );
}
