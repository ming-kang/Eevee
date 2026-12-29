import {
  isValidEnvVarName,
  type ProjectEnv,
  type UpdateProjectRequest,
  type Workspace,
} from "@eevee/protocol";
import { type Locale, pickLabel } from "../../i18n.ts";

export type WorkspaceRow = {
  id: number;
  value: string;
  original?: Workspace;
  choice?: "move" | "replace";
};
export type EnvRow = { id: number; name: string; value: string };

export function workspaceRows(roots?: readonly Workspace[]): WorkspaceRow[] {
  return roots?.length
    ? roots.map((original, id) => ({ id, original, value: original.path }))
    : [{ id: 0, value: "" }];
}

export function workspaceEdits(rows: readonly WorkspaceRow[], locale: Locale = "zh-CN") {
  const roots: NonNullable<UpdateProjectRequest["workspaces"]>["roots"] = [];
  const issues: Record<string, string> = {};
  const seen = new Set<string>();
  const required = pickLabel(locale, "请选择目录。", "Choose a directory.");
  for (const { id, value, original, choice } of rows) {
    const path = value.trim();
    if (!path) {
      if (original) issues[id] = required;
      continue;
    }
    const changed = original && path !== original.path;
    if (seen.has(path))
      issues[id] = pickLabel(locale, "目录已在列表中。", "Directory already listed.");
    else if (changed && !choice)
      issues[id] = pickLabel(
        locale,
        "请选择迁移或替换工作区。",
        "Choose whether to move or replace this workspace.",
      );
    roots.push(
      original && (!changed || choice === "move") ? { key: original.key, path } : { path },
    );
    seen.add(path);
  }
  if (!roots.length) issues[rows[0]?.id ?? 0] = required;
  return { roots, issues };
}

export function directoryTitle(value: string) {
  const path = value.trim().replace(/[/\\]+$/, "");
  const name = path.split(/[/\\]/).at(-1) ?? "";
  return /^(?:\.{1,2}|~)$/.test(name) ? "" : name;
}

export function broadDirectory(value: string) {
  return /^(?:~|\/|\/root|\/(?:home|Users)\/[^/]+|[a-z]:|[a-z]:[/\\]Users[/\\][^/\\]+)[/\\]?$/i.test(
    value.trim(),
  );
}

export function envRowsFromRecord(env?: ProjectEnv): EnvRow[] {
  return Object.entries(env ?? {}).map(([name, value], id) => ({ id, name, value }));
}

type Environment = { env: ProjectEnv } | { issue: { rowId: number; message: string } };
export function projectEnvFromRows(rows: readonly EnvRow[], locale: Locale = "zh-CN"): Environment {
  const entries = new Map<string, string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    let message: string | undefined;
    if (!name) message = pickLabel(locale, "请输入变量名。", "Enter a variable name.");
    else if (!isValidEnvVarName(name))
      message = pickLabel(locale, `变量名无效：${name}`, `Invalid variable name: ${name}`);
    else if (entries.has(name))
      message = pickLabel(locale, `变量名重复：${name}`, `Duplicate variable name: ${name}`);
    if (message) return { issue: { rowId: row.id, message } };
    entries.set(name, row.value);
  }
  return { env: Object.fromEntries(entries) };
}

const assignment =
  /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^#\r\n]*)[ \t]*(?:#.*)?$/gm;

export function pasteEnvRows(rows: readonly EnvRow[], at: number, text: string) {
  const values = new Map<string, string>();
  for (const [, name, raw] of text.replaceAll("\r\n", "\n").matchAll(assignment)) {
    if (!name || raw === undefined) continue;
    const trimmed = raw.trim();
    const quote = /^(["'`])[\s\S]*\1$/.exec(trimmed)?.[1];
    const value = quote ? trimmed.slice(1, -1) : trimmed;
    values.set(name, quote === '"' ? value.replaceAll("\\n", "\n") : value);
  }
  if (!values.size) return;
  const result = rows
    .filter((row) => row.id !== at || row.name.trim() || row.value)
    .map((row) => {
      const name = row.name.trim();
      const value = values.get(name);
      values.delete(name);
      return value === undefined ? row : { ...row, value };
    });
  let id = Math.max(-1, ...rows.map((row) => row.id)) + 1;
  for (const [name, value] of values) result.push({ id: id++, name, value });
  return result;
}
