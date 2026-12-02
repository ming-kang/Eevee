export type KeyValueRow = {
  readonly uid: number;
  readonly key: string;
  readonly value: string;
};

export type KeyValueRowError =
  | { readonly code: "missing_key"; readonly row: number }
  | { readonly code: "missing_value"; readonly row: number; readonly key: string }
  | { readonly code: "invalid_key"; readonly row: number; readonly key: string };

export type ParseKeyValueRowsOptions = {
  readonly allowEmptyValue?: boolean;
  readonly trimValue?: boolean;
  readonly validateKey?: (key: string) => boolean;
};

export type ParseKeyValueRowsResult =
  | { readonly ok: true; readonly value: Record<string, string> | undefined }
  | { readonly ok: false; readonly error: KeyValueRowError };

export type KeyValueTextError =
  | { readonly code: "expected_pair"; readonly line: number }
  | { readonly code: "missing_key"; readonly line: number }
  | { readonly code: "invalid_key"; readonly line: number; readonly key: string };

export type FormatKeyValueTextOptions = {
  readonly quoteValues?: boolean;
};

export type ParseKeyValueTextOptions = {
  readonly allowComments?: boolean;
  readonly unquoteValues?: boolean;
  readonly validateKey?: (key: string) => boolean;
};

export type ParseKeyValueTextResult =
  | { readonly ok: true; readonly value: Record<string, string> }
  | {
      readonly ok: false;
      readonly value: Record<string, string>;
      readonly error: KeyValueTextError;
    };

let nextRowUid = 1;

export function createEmptyKeyValueRow(): KeyValueRow {
  return { uid: nextRowUid++, key: "", value: "" };
}

export function recordToKeyValueRows(
  record: Readonly<Record<string, string>> | undefined,
): KeyValueRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    uid: nextRowUid++,
    key,
    value,
  }));
}

export function parseKeyValueRows(
  rows: readonly KeyValueRow[],
  options: ParseKeyValueRowsOptions = {},
): ParseKeyValueRowsResult {
  const { allowEmptyValue = false, trimValue = true, validateKey } = options;
  const result: Record<string, string> = {};

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row) continue;
    const key = row.key.trim();
    const value = trimValue ? row.value.trim() : row.value;
    if (!key && row.value.trim() === "") continue;
    if (!key) return { ok: false, error: { code: "missing_key", row: index + 1 } };
    if (validateKey && !validateKey(key)) {
      return { ok: false, error: { code: "invalid_key", row: index + 1, key } };
    }
    if (!allowEmptyValue && value.trim() === "") {
      return { ok: false, error: { code: "missing_value", row: index + 1, key } };
    }
    result[key] = value;
  }

  return { ok: true, value: Object.keys(result).length > 0 ? result : undefined };
}

function needsQuoting(value: string): boolean {
  if (value.length === 0) return false;
  if (value.trim() !== value) return true;
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith("#")) return true;
  return /[\r\n\0]/.test(value);
}

export function formatKeyValueText(
  record: Readonly<Record<string, string>> | undefined,
  options: FormatKeyValueTextOptions = {},
): string {
  if (!record) return "";
  const { quoteValues = false } = options;
  return Object.entries(record)
    .map(
      ([key, value]) =>
        `${key}=${quoteValues && needsQuoting(value) ? JSON.stringify(value) : value}`,
    )
    .join("\n");
}

function parseQuotedValue(trimmedValue: string): string {
  if (trimmedValue.startsWith('"') && trimmedValue.endsWith('"') && trimmedValue.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmedValue);
      return typeof parsed === "string" ? parsed : trimmedValue.slice(1, -1);
    } catch {
      return trimmedValue.slice(1, -1);
    }
  }
  if (trimmedValue.startsWith("'") && trimmedValue.endsWith("'") && trimmedValue.length >= 2) {
    return trimmedValue.slice(1, -1);
  }
  return trimmedValue;
}

export function parseKeyValueText(
  text: string,
  options: ParseKeyValueTextOptions = {},
): ParseKeyValueTextResult {
  const { allowComments = false, unquoteValues = false, validateKey } = options;
  const value: Record<string, string> = {};
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed || (allowComments && trimmed.startsWith("#"))) continue;
    const eq = rawLine.indexOf("=");
    if (eq < 0) {
      return { ok: false, value, error: { code: "expected_pair", line: i + 1 } };
    }
    const key = rawLine.slice(0, eq).trim();
    if (!key) {
      return { ok: false, value, error: { code: "missing_key", line: i + 1 } };
    }
    if (validateKey && !validateKey(key)) {
      return { ok: false, value, error: { code: "invalid_key", line: i + 1, key } };
    }
    const trimmedValue = rawLine.slice(eq + 1).trim();
    value[key] = unquoteValues ? parseQuotedValue(trimmedValue) : trimmedValue;
  }

  return { ok: true, value };
}
