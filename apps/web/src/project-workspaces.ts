import type { UpdateProjectRequest, Workspace } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type FolderRow = {
  id: number;
  value: string;
  original?: Workspace;
  choice?: "move" | "replace";
};

export function workspaceRows(roots?: readonly Workspace[]): FolderRow[] {
  return (
    roots?.map((original, id) => ({ id, original, value: original.path })) ?? [{ id: 0, value: "" }]
  );
}

export function moveUp(rows: FolderRow[], index: number) {
  const item = rows[index];
  if (!item || index < 1) return rows;
  return rows.toSpliced(index, 1).toSpliced(index - 1, 0, item);
}

export function workspaceEdits(rows: FolderRow[]) {
  const issues: Record<string, LocaleKey> = {};
  const roots: NonNullable<UpdateProjectRequest["workspaces"]>["roots"] = [];
  const seen = new Set<string>();
  for (const { id, value, original, choice } of rows) {
    const path = value.trim();
    const field = `workspace-${id}`;
    if (!path) {
      if (original) issues[field] = "Choose a directory.";
      continue;
    }
    const changed = original && path !== original.path;
    if (seen.has(path)) issues[field] = "This directory is already listed.";
    else if (changed && !choice)
      issues[field] = "Choose whether existing links should follow this folder.";
    seen.add(path);
    roots.push(
      original && (!changed || choice === "move") ? { key: original.key, path } : { path },
    );
  }
  if (!roots.length) issues[`workspace-${rows[0]?.id}`] = "Choose a directory.";
  return { issues, roots };
}
