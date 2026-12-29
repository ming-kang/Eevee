export const ROW_LIMIT = 500;
export const COLUMN_LIMIT = 50;

export type Row = { start: number; end: number; cells: string[] };
export type Sheet = { name: string; rows: Row[]; columns?: string[]; truncated: boolean };

export type TableCursor = { offset: number; line: number; header: Row };

export function delimitedTable(
  name: string,
  text: string,
  separator: "," | "\t",
  cursor?: TableCursor,
): Sheet & { next?: TableCursor } {
  const rows: Row[] = cursor ? [cursor.header] : [];
  let cells: string[] = [];
  let value = "";
  let quoted = false;
  let start = cursor?.line ?? 1;
  let line = start;
  let truncated = false;
  const finishCell = () => {
    if (cells.length < COLUMN_LIMIT) cells.push(value);
    else truncated = true;
    value = "";
  };
  const finishRow = () => {
    finishCell();
    rows.push({ start, end: line, cells });
    cells = [];
    start = ++line;
  };
  const offset = cursor?.offset ?? (text.charCodeAt(0) === 0xfeff ? 1 : 0);
  for (let i = offset; i < text.length; i++) {
    if (rows.length === ROW_LIMIT && rows[0]) {
      return { name, rows, truncated, next: { offset: i, line, header: rows[0] } };
    }
    const char = text[i];
    if (char === '"' && quoted && text[i + 1] === '"') {
      value += '"';
      i++;
    } else if (char === '"' && (quoted || !value)) {
      quoted = !quoted;
    } else if (!quoted && char === separator) {
      finishCell();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      if (quoted) {
        value += "\n";
        line++;
      } else {
        finishRow();
        continue;
      }
    } else value += char;
    if (i + 1 === text.length) finishRow();
  }
  return { name, rows, truncated };
}
