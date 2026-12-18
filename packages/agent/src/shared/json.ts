import { type ParseError, parse, printParseErrorCode } from "jsonc-parser";

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export class JsoncParseError extends SyntaxError {
  readonly offset: number;
  readonly line: number;
  readonly column: number;

  constructor(message: string, offset: number, line: number, column: number) {
    super(message);
    this.name = "JsoncParseError";
    this.offset = offset;
    this.line = line;
    this.column = column;
  }
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const lines = before.split(/\r\n|\r|\n/);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

export function parseJsonc(text: string): unknown {
  const clean = stripBom(text);
  const errors: ParseError[] = [];
  const value: unknown = parse(clean, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first !== undefined) {
    const { line, column } = offsetToLineColumn(clean, first.offset);
    throw new JsoncParseError(
      `${printParseErrorCode(first.error)} at line ${line} column ${column}`,
      first.offset,
      line,
      column,
    );
  }
  return value;
}

export function canonicalJson(value: unknown, precomputed?: ReadonlyMap<object, string>): string {
  if (typeof value === "object" && value !== null) {
    const cached = precomputed?.get(value);
    if (cached !== undefined) return cached;
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item, precomputed)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, precomputed)}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
