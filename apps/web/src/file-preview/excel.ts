import { type DenseWorkSheet, read, utils } from "@e965/xlsx";
import { PreviewLimit } from "./limits.ts";
import { COLUMN_LIMIT, ROW_LIMIT, type Row, type Sheet } from "./tables.ts";

export function readExcel(bytes: ArrayBuffer): Sheet[] {
  const header = new DataView(bytes);
  if (header.byteLength < 4 || ![0x04034b50, 0xe011cfd0].includes(header.getUint32(0, true)))
    throw new Error("Invalid Excel file");
  const book = read(bytes, {
    dense: true,
    sheetRows: ROW_LIMIT,
    cellHTML: false,
    cellFormula: false,
    bookVBA: false,
  });
  if (!book.SheetNames.length) throw new Error("No worksheets");
  let budget = 500_000;
  return book.SheetNames.map((name) => {
    const sheet = book.Sheets[name] as DenseWorkSheet | undefined;
    const reference = (sheet?.["!fullref"] as string | undefined) ?? sheet?.["!ref"];
    const rows: Row[] = [];
    if (!sheet || !reference) return { name, rows, truncated: false };
    const { s, e } = utils.decode_range(reference);
    const truncated = e.r >= ROW_LIMIT || e.c - s.c >= COLUMN_LIMIT;
    if (!sheet["!data"]?.length) return { name, rows, truncated };
    const columns = Array.from({ length: Math.min(COLUMN_LIMIT, e.c - s.c + 1) }, (_, i) =>
      utils.encode_col(s.c + i),
    );
    for (let row = s.r; row <= Math.min(e.r, ROW_LIMIT - 1); row++) {
      budget -= columns.length;
      if (budget < 0) throw new PreviewLimit("complex");
      const cells = columns.map((_, i) => {
        const cell = sheet["!data"]?.[row]?.[s.c + i];
        return cell ? utils.format_cell(cell) : "";
      });
      rows.push({ start: row + 1, end: row + 1, cells });
    }
    return { name, columns, rows, truncated };
  });
}
