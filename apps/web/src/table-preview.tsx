import { memo, useEffect, useMemo, useRef } from "react";
import { useI18n } from "./i18n.tsx";
import { tablePreview } from "./preview.ts";
import { intersects, type PreviewRange, revealPreview } from "./preview-focus.ts";
import { Empty } from "./ui.tsx";

export const TablePreview = memo(function TablePreview({
  source,
  delimiter,
  focus,
}: {
  source: string;
  delimiter: "," | "\t";
  focus?: PreviewRange;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const preview = useMemo(() => tablePreview(source, delimiter, focus), [source, delimiter, focus]);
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
  const [headers, ...body] = preview.rows;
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
              <th scope="col" key={`${index}:${cell}`}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row) => (
            <tr
              key={row.start}
              data-lines={`${row.start}-${row.end}`}
              data-preview-focus={intersects(row, focus) || undefined}
            >
              {row.cells.map((cell, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: table cells follow file order.
                <td key={`${index}:${cell}`}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {preview.truncated && <Empty>{t("Showing the first 250 rows.")}</Empty>}
    </div>
  );
});
