import type { CellObject, DenseWorkSheet, WorkBook } from "@e965/xlsx";

const ROWS = 500;
const COLUMNS = 50;

export async function readSpreadsheet(data: ArrayBuffer) {
  const { read, utils } = await import("@e965/xlsx");
  const workbook: WorkBook = read(data, {
    dense: true,
    sheetRows: ROWS,
    cellHTML: false,
    cellFormula: false,
    bookVBA: false,
  });
  if (!workbook.SheetNames.length) throw new Error("Workbook is unavailable.");
  return workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name] as DenseWorkSheet | undefined;
    const reference = (sheet?.["!fullref"] as string | undefined) ?? sheet?.["!ref"];
    const range = reference ? utils.decode_range(reference) : undefined;
    if (!range || !sheet) return { name, columns: [], rows: [], truncated: false };
    const truncated = range.e.r >= ROWS || range.e.c - range.s.c >= COLUMNS;
    if (!sheet["!data"]?.length) return { name, columns: [], rows: [], truncated };
    const columns = Array.from(
      { length: Math.min(COLUMNS, range.e.c - range.s.c + 1) },
      (_, offset) => utils.encode_col(range.s.c + offset),
    );
    const rows = [];
    for (let row = range.s.r; row <= Math.min(range.e.r, ROWS - 1); row++) {
      const cells = columns.map((_, offset) => {
        const cell: CellObject | undefined = sheet["!data"]?.[row]?.[range.s.c + offset];
        return cell ? utils.format_cell(cell) : "";
      });
      rows.push({ number: row + 1, cells });
    }
    return { name, columns, rows, truncated };
  });
}
