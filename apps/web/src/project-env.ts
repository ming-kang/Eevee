import { isValidEnvVarName, type ProjectEnv } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type EnvRow = { readonly id: number; readonly name: string; readonly value: string };

export type EnvIssue = {
  readonly rowId: number;
  readonly message: LocaleKey;
  readonly params: Readonly<Record<string, string | number>>;
};

export function envRowsFromRecord(env: ProjectEnv | undefined): EnvRow[] {
  return Object.entries(env ?? {}).map(([name, value], id) => ({ id, name, value }));
}

export function projectEnvFromRows(
  rows: readonly EnvRow[],
): { readonly env: ProjectEnv } | { readonly issue: EnvIssue } {
  const env: ProjectEnv = {};
  for (const [index, row] of rows.entries()) {
    const name = row.name.trim();
    if (!name) {
      if (!row.value) continue;
      return {
        issue: {
          rowId: row.id,
          message: "Variable {count} needs a name.",
          params: { count: index + 1 },
        },
      };
    }
    if (!isValidEnvVarName(name)) {
      return {
        issue: { rowId: row.id, message: "Invalid variable name: {name}", params: { name } },
      };
    }
    if (Object.hasOwn(env, name)) {
      return {
        issue: { rowId: row.id, message: "Duplicate variable name: {name}", params: { name } },
      };
    }
    env[name] = row.value;
  }
  return { env };
}
