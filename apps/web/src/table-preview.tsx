import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { TABLE_ROWS, tablePreview } from "./preview.ts";
import { intersects, type PreviewRange, revealPreview } from "./preview-focus.ts";
import { Empty } from "./ui.tsx";

const SEARCHED_ROWS = 5_000;

export const TablePreview = memo(function TablePreview({
  source,
  delimiter,
  focus,
  searching = false,
}: {
  source: string;
  delimiter: "," | "\t";
  focus?: PreviewRange;
  searching?: boolean;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const [chosen, setLimit] = useState(TABLE_ROWS);
  const limit = searching ? Math.max(chosen, SEARCHED_ROWS) : chosen;
  const preview = useMemo(
    () => tablePreview(source, delimiter, { limit, ...(focus && { focus }) }),
    [source, delimiter, limit, focus],
  );
  useEffect(() => {
    if (focus && preview) revealPreview(root.current);
  }, [focus, preview]);
  if (preview.selection) {
    const { before, selected, after } = preview.selection;
    return (
      <div className="scroll document-prose" ref={root}>
        <pre className="preview-source">
          {before}
          <mark data-preview-focus>{selected}</mark>
          {after}
        </pre>
      </div>
    );
  }
  const { rows, total } = preview;
  const [headers, ...body] = rows;
  if (!headers) return <Empty>{t("Empty table.")}</Empty>;
  return (
    <div className="table-preview scroll" ref={root}>
      <table>
        <thead>
          <tr
            data-lines={`${headers.start}-${headers.end}`}
            data-preview-focus={intersects(headers, focus) || undefined}
          >
            {headers.cells.map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: table columns follow file order.
              <th scope="col" key={`${index}:${cell}`} data-row={index ? undefined : ""}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, line) => (
            <tr
              key={row.start}
              data-lines={`${row.start}-${row.end}`}
              data-preview-focus={intersects(row, focus) || undefined}
            >
              {row.cells.map((cell, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: table cells follow file order.
                <td key={`${index}:${cell}`} data-row={index ? undefined : line + 1}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="table-preview-footer">
        <span>
          {rows.length < total
            ? t("Showing {shown} of {total} rows", {
                shown: (rows.length - 1).toLocaleString(),
                total: (total - 1).toLocaleString(),
              })
            : t("{count} rows", { count: total - 1 })}
        </span>
        {rows.length < total && (
          <button
            type="button"
            className="tab"
            onClick={() => setLimit(rows.length + TABLE_ROWS * 4)}
          >
            {t("Show more")}
          </button>
        )}
      </div>
    </div>
  );
});
