export type ColumnKind = "number" | "code" | "short" | "text";

export function classifyColumn(cells: readonly string[]): ColumnKind {
  const nonEmpty = cells.map((c) => c.trim()).filter((c) => c.length > 0);
  if (nonEmpty.length === 0) return "short";

  const numRe = /^[+-]?([$€£¥]?\d[\d,_]*(\.\d+)?%?|\d+(\.\d+)?\s*(ms|s|m|h|k|M|B|KB|MB|GB|px|%)?)$/;
  if (nonEmpty.every((c) => numRe.test(c) || c === "—" || c === "-" || c === "N/A")) {
    return "number";
  }

  const codeRe = /^`[^`]+`$|^(?=.*[./_:@-])[A-Za-z0-9_./:@-]+$/;
  if (nonEmpty.every((c) => c.length <= 44 && codeRe.test(c))) {
    return "code";
  }

  const maxLen = nonEmpty.reduce((m, c) => Math.max(m, c.length), 0);
  return maxLen <= 18 ? "short" : "text";
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function tableToCsv(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function tableToMarkdown(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  aligns?: readonly ("left" | "center" | "right" | null | undefined)[],
): string {
  const headerLine = `| ${headers.map(escapeMdCell).join(" | ")} |`;
  const sepCells = headers.map((_, idx) => {
    const a = aligns?.[idx];
    if (a === "right") return "---:";
    if (a === "center") return ":---:";
    return "---";
  });
  const sepLine = `| ${sepCells.join(" | ")} |`;
  const bodyLines = rows.map((row) => `| ${row.map(escapeMdCell).join(" | ")} |`);
  return [headerLine, sepLine, ...bodyLines].join("\n");
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export type MarkdownHeading = {
  readonly id: string;
  readonly depth: 1 | 2 | 3;
  readonly text: string;
};

export function slugifyHeading(text: string, index: number): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .slice(0, 48);
  return `h-${index}-${base || "section"}`;
}

export type CodeRange = {
  readonly start: number;
  readonly end: number;
};

function isEscapedByBackslash(text: string, index: number): boolean {
  let count = 0;
  for (let pos = index - 1; pos >= 0 && text[pos] === "\\"; pos--) {
    count++;
  }
  return count % 2 === 1;
}

export function findCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let index = 0;
  let atLineStart = true;

  while (index < text.length) {
    if (atLineStart) {
      let spaces = 0;
      let pos = index;
      while (spaces < 3 && pos < text.length && text[pos] === " ") {
        spaces++;
        pos++;
      }
      const fenceChar = text[pos];
      if (fenceChar === "`" || fenceChar === "~") {
        let fenceLen = 0;
        while (pos + fenceLen < text.length && text[pos + fenceLen] === fenceChar) {
          fenceLen++;
        }
        if (fenceLen >= 3) {
          const lineEndRaw = text.indexOf("\n", pos + fenceLen);
          const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
          const info = text.slice(pos + fenceLen, lineEnd);
          if (fenceChar !== "`" || !info.includes("`")) {
            let scan = lineEndRaw === -1 ? text.length : lineEndRaw + 1;
            let fenceEnd = text.length;
            while (scan < text.length) {
              const nextNewline = text.indexOf("\n", scan);
              const currLineEnd = nextNewline === -1 ? text.length : nextNewline;
              let closeSpaces = 0;
              let closePos = scan;
              while (closeSpaces < 3 && closePos < currLineEnd && text[closePos] === " ") {
                closeSpaces++;
                closePos++;
              }
              let closeLen = 0;
              while (closePos + closeLen < currLineEnd && text[closePos + closeLen] === fenceChar) {
                closeLen++;
              }
              if (closeLen >= fenceLen) {
                let onlyTrailingWhitespace = true;
                for (let tail = closePos + closeLen; tail < currLineEnd; tail++) {
                  const ch = text[tail];
                  if (ch !== " " && ch !== "\t" && ch !== "\r") {
                    onlyTrailingWhitespace = false;
                    break;
                  }
                }
                if (onlyTrailingWhitespace) {
                  fenceEnd = nextNewline === -1 ? text.length : nextNewline + 1;
                  break;
                }
              }
              scan = nextNewline === -1 ? text.length : nextNewline + 1;
            }
            ranges.push({ start: index, end: fenceEnd });
            index = fenceEnd;
            atLineStart = true;
            continue;
          }
        }
      }
    }

    if (text[index] === "`" && !isEscapedByBackslash(text, index)) {
      let tickLen = 0;
      while (index + tickLen < text.length && text[index + tickLen] === "`") {
        tickLen++;
      }
      let scan = index + tickLen;
      let closedEnd: number | undefined;
      while (scan < text.length) {
        if (text[scan] === "\n") {
          let lookahead = scan + 1;
          while (
            lookahead < text.length &&
            (text[lookahead] === " " || text[lookahead] === "\t" || text[lookahead] === "\r")
          ) {
            lookahead++;
          }
          if (text[lookahead] === "\n") break;
        }
        if (text[scan] === "`") {
          let closeLen = 0;
          while (scan + closeLen < text.length && text[scan + closeLen] === "`") {
            closeLen++;
          }
          if (closeLen === tickLen) {
            closedEnd = scan + closeLen;
            break;
          }
          scan += closeLen;
          continue;
        }
        scan++;
      }
      if (closedEnd !== undefined) {
        ranges.push({ start: index, end: closedEnd });
        index = closedEnd;
        atLineStart = false;
        continue;
      }
      index += tickLen;
      atLineStart = false;
      continue;
    }

    atLineStart = text[index] === "\n";
    index++;
  }

  return ranges;
}

export function overlapsCodeRange(
  start: number,
  end: number,
  ranges: readonly CodeRange[],
): boolean {
  for (const range of ranges) {
    if (range.start >= end) return false;
    if (range.end > start) return true;
  }
  return false;
}
