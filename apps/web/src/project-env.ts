import { isValidEnvVarName, type ProjectEnv } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type EnvRow = { readonly id: number; readonly name: string; readonly value: string };

type EnvIssue = {
  readonly rowId: number;
  readonly message: LocaleKey;
  readonly params: Readonly<Record<string, string | number>>;
};

export function envRowsFromRecord(env: ProjectEnv | undefined): EnvRow[] {
  return Object.entries(env ?? {}).map(([name, value], id) => ({ id, name, value }));
}

const ENV_LINE =
  /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^#\r\n]*)?[ \t]*(?:#.*)?$/gm;

export function parseEnvText(text: string): ProjectEnv {
  const env: ProjectEnv = {};
  for (const [, name, raw = ""] of text.replaceAll("\r\n", "\n").matchAll(ENV_LINE)) {
    if (!name) continue;
    const value = raw.trim();
    const quote = /^(["'`])[\s\S]*\1$/.exec(value)?.[1];
    const inner = quote ? value.slice(1, -1) : value;
    env[name] = quote === '"' ? inner.replaceAll("\\n", "\n") : inner;
  }
  return env;
}

export function pasteEnvRows(
  rows: readonly EnvRow[],
  at: number,
  text: string,
): EnvRow[] | undefined {
  if (!/[\r\n]/.test(text.trim()) && !/^\s*(?:export\s+)?[\w.-]+\s*=/.test(text)) return undefined;
  const pasted = Object.entries(parseEnvText(text));
  if (!pasted.length) return undefined;
  const values = new Map(pasted);
  const kept = rows
    .filter(({ id, name, value }) => id !== at || name.trim() || value)
    .map((row) => {
      const name = row.name.trim();
      const value = values.get(name);
      values.delete(name);
      return value === undefined ? row : { ...row, value };
    });
  const next = Math.max(-1, ...rows.map(({ id }) => id)) + 1;
  return [
    ...kept,
    ...[...values].map(([name, value], index) => ({ id: next + index, name, value })),
  ];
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
