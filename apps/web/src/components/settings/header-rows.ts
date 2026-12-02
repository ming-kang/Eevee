import { isValidEnvVarName } from "@eevee/protocol";
import { type TranslateFn, t } from "../../lib/i18n.ts";
import {
  createEmptyKeyValueRow,
  type KeyValueRow,
  parseKeyValueRows,
  recordToKeyValueRows,
} from "../../lib/key-value.ts";

export type HeaderRow = KeyValueRow;
export { createEmptyKeyValueRow as createEmptyHeaderRow, recordToKeyValueRows as headersToRows };

export function rowsToHeaders(
  rows: readonly HeaderRow[],
  label?: string,
  translate: TranslateFn = t,
): Record<string, string> | undefined {
  const resolvedLabel = label ?? translate("headers.defaultLabel");
  const parsed = parseKeyValueRows(rows, { allowEmptyValue: false, trimValue: true });
  if (parsed.ok) return parsed.value;
  switch (parsed.error.code) {
    case "missing_key":
      throw new Error(
        translate("headers.missingKey", { label: resolvedLabel, row: parsed.error.row }),
      );
    case "missing_value":
      throw new Error(
        translate("headers.missingValue", { label: resolvedLabel, key: parsed.error.key }),
      );
    case "invalid_key":
      throw new Error(
        translate("env.row.invalidName", {
          label: resolvedLabel,
          row: parsed.error.row,
          key: parsed.error.key,
        }),
      );
  }
}

export function rowsToEnvMap(
  rows: readonly HeaderRow[],
  label?: string,
  translate: TranslateFn = t,
): Record<string, string> | undefined {
  const resolvedLabel = label ?? translate("mcp.label.env");
  const parsed = parseKeyValueRows(rows, {
    allowEmptyValue: true,
    trimValue: false,
    validateKey: isValidEnvVarName,
  });
  if (parsed.ok) return parsed.value;
  switch (parsed.error.code) {
    case "missing_key":
      throw new Error(
        translate("env.row.missingKey", { label: resolvedLabel, row: parsed.error.row }),
      );
    case "invalid_key":
      throw new Error(
        translate("env.row.invalidName", {
          label: resolvedLabel,
          row: parsed.error.row,
          key: parsed.error.key,
        }),
      );
    case "missing_value":
      throw new Error(
        translate("headers.missingValue", { label: resolvedLabel, key: parsed.error.key }),
      );
  }
}
