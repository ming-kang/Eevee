import type { DirectoryEntry, ListDirectoriesResponse, MessageAttachment } from "@eevee/protocol";

import { shortestUniqueSuffixes, suffixTails } from "../lib/workspace-labels.ts";

export type LocalFile = Extract<MessageAttachment, { kind: "local" }>;
export type History = { current: string; back: string[]; forward: string[] };
export type Direction = "back" | "forward";
export type Sort = "name" | "size" | "modifiedAt";
export type Page = ListDirectoriesResponse & { next: number };

export function visit(history: History, path: string, move?: Direction): History {
  const { current, back, forward } = history;
  if (path === current) return history;
  return {
    current: path,
    back: move === "back" ? back.slice(0, -1) : current ? [...back, current] : [],
    forward:
      move === "back" ? [...forward, current] : move === "forward" ? forward.slice(0, -1) : [],
  };
}

export function address(raw: string, current: string) {
  const path = raw.trim().replace(/^"(.*)"$/, "$1");
  if (!path) return;
  if (/^[/\\](?![/\\])/.test(path)) {
    const root = /^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i.exec(current)?.[0];
    if (root) return root + path;
  }
  if (!current || /^(?:~(?:[/\\]|$)|[/\\]|[a-z]:)/i.test(path)) return path;
  const sep = current.includes("\\") ? "\\" : "/";
  return current + (current.endsWith(sep) ? "" : sep) + path;
}

export function crumbs(path: string) {
  const root = /^(?:[a-z]:[/\\]?|[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?|\/)/i.exec(path)?.[0] ?? "";
  const result = root ? [{ name: root, path: root }] : [];
  const tail = path.slice(root.length);
  for (const part of tail.matchAll(root === "/" ? /[^/]+/g : /[^/\\]+/g)) {
    result.push({ name: part[0], path: root + tail.slice(0, part.index + part[0].length) });
  }
  return result;
}

export function pickerLabels(items: readonly { path: string }[]) {
  return shortestUniqueSuffixes(
    items.map(({ path }) => {
      const parts = crumbs(path);
      return suffixTails(
        parts.map(({ name }, i) =>
          i === 0 && parts.length > 1 ? name.replace(/[/\\]$/, "") : name,
        ),
      );
    }),
  );
}

export function broad(path: string, roots: DirectoryEntry[]) {
  return (
    /^(?:~|\/|\/root|\/(?:Users|home)\/[^/]+|[a-z]:|[a-z]:[/\\]Users[/\\][^/\\]+|[/\\]{2}[^/\\]+[/\\][^/\\]+)[/\\]?$/i.test(
      path,
    ) || roots.some((e) => e.path === path && (e.place === "home" || e.place === "system"))
  );
}

export function mergePage(
  previous: Page | undefined,
  page: ListDirectoriesResponse,
  offset: number,
): Page {
  const entries = new Map(
    (offset && previous?.resolvedDir === page.resolvedDir ? previous.entries : []).map((item) => [
      item.path,
      item,
    ]),
  );
  for (const item of page.entries) entries.set(item.path, item);
  return { ...page, entries: [...entries.values()], next: offset + page.entries.length };
}

function local(entry?: DirectoryEntry): LocalFile | undefined {
  if (entry?.kind !== "file" || entry.size === undefined || entry.modifiedAt === undefined) return;
  const { name, path, size, modifiedAt } = entry;
  return { kind: "local", name, path, size, modifiedAt };
}

export function fileCursor(entries: DirectoryEntry[], file: DirectoryEntry) {
  return entries.findIndex((entry) => entry.path === file.path);
}

export function addFiles(files: LocalFile[], entries: DirectoryEntry[]) {
  const items = new Map(files.map((file) => [file.path, file]));
  for (const entry of entries) {
    const file = local(entry);
    if (file) items.set(file.path, file);
  }
  return [...items.values()];
}

export async function verifyFiles(
  files: LocalFile[],
  inspect: (path: string) => Promise<DirectoryEntry | undefined>,
  changed: string,
  signal: AbortSignal,
) {
  const confirmed: LocalFile[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    const latest = local(await inspect(file.path));
    signal.throwIfAborted();
    if (
      !latest ||
      latest.path !== file.path ||
      latest.size !== file.size ||
      latest.modifiedAt !== file.modifiedAt
    )
      throw new Error(`${changed} · ${file.path}`);
    confirmed.push(latest);
  }
  return confirmed;
}
