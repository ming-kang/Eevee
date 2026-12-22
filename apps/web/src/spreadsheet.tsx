import { type ReactNode, useCallback, useState } from "react";
import { useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { readSpreadsheet } from "./spreadsheet-model.ts";
import { Empty } from "./ui.tsx";

export default function Spreadsheet({
  load,
  failed,
}: {
  load: (signal: AbortSignal) => Promise<ArrayBuffer>;
  failed: ReactNode;
}) {
  const { t } = useI18n();
  const [active, setActive] = useState(0);
  const read = useCallback((signal: AbortSignal) => load(signal).then(readSpreadsheet), [load]);
  const sheets = useQuery(read);
  const sheet = sheets.data?.[active];
  if (sheets.error) return failed;
  if (!sheet) return <Empty>{t("Loading…")}</Empty>;
  return (
    <>
      {sheet.rows.length ? (
        <div className="table-preview spreadsheet-table scroll">
          <table aria-label={sheet.name}>
            <thead>
              <tr>
                {sheet.columns.map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map(({ number, cells }) => (
                <tr key={number}>
                  {cells.map((cell, index) => (
                    <td key={sheet.columns[index]}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>{t("Empty table.")}</Empty>
      )}
      {sheet.truncated && (
        <div className="spreadsheet-caption">{t("Showing up to 500 rows and 50 columns.")}</div>
      )}
      <nav className="sheet-strip" aria-label={t("Workbook sheets")}>
        {sheets.data?.map(({ name }, index) => (
          <button
            type="button"
            key={name}
            className="tab"
            aria-pressed={active === index}
            onClick={() => setActive(index)}
          >
            {name}
          </button>
        ))}
      </nav>
    </>
  );
}
