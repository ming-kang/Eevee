import { type ReactNode, useCallback, useState } from "react";
import { useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { readSpreadsheet } from "./spreadsheet-model.ts";
import { Empty, Loading } from "./ui.tsx";

export default function Spreadsheet({ bytes, failed }: { bytes: ArrayBuffer; failed: ReactNode }) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState({ bytes, index: 0 });
  if (chosen.bytes !== bytes) setChosen({ bytes, index: 0 });
  const active = chosen.index;
  const read = useCallback(() => readSpreadsheet(bytes), [bytes]);
  const sheets = useQuery(read);
  const sheet = sheets.data?.[active];
  if (sheets.error) return failed;
  if (!sheet) return <Loading />;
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
        <div className="spreadsheet-caption">{t("First 500 rows and 50 columns")}</div>
      )}
      <nav className="sheet-strip" aria-label={t("Workbook sheets")}>
        {sheets.data?.map(({ name }, index) => (
          <button
            type="button"
            key={name}
            className="tab"
            aria-pressed={active === index}
            onClick={() => setChosen({ bytes, index })}
          >
            {name}
          </button>
        ))}
      </nav>
    </>
  );
}
