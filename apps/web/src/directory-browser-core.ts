import type { DirectoryEntry } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { describeApiProblem, type Problem, ProblemError } from "./error-messages.ts";

export type PickedFile = { name: string; path: string; size: number; modifiedAt: number };
export type PickerHistory = { past: string[]; current: string; future: string[] };
export type Direction = "back" | "forward";

export function travel(
  history: PickerHistory,
  current: string,
  direction?: Direction,
): PickerHistory {
  const { past, current: previous, future } = history;
  if (previous === current) return history;
  return {
    current,
    past: direction === "back" ? past.slice(0, -1) : previous ? [...past, previous] : [],
    future:
      direction === "back"
        ? [...future, previous]
        : direction === "forward"
          ? future.slice(0, -1)
          : [],
  };
}

export function pickerAddress(input: string, current: string) {
  const path = input.trim().replace(/^"(.*)"$/, "$1");
  if (!path) return undefined;
  if (/^[/\\](?![/\\])/.test(path)) {
    const volume = /^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i.exec(current)?.[0];
    if (volume) return volume + path;
  }
  if (!current || /^(?:~(?:[/\\]|$)|[/\\]|[a-z]:)/i.test(path)) return path;
  const separator = current.startsWith("/") ? "/" : "\\";
  return current + (current.endsWith(separator) ? "" : separator) + path;
}

export function pickerTarget(
  data: { resolvedDir: string; exactDirectory: string | null },
  child?: string,
) {
  if (data.exactDirectory !== data.resolvedDir) return undefined;
  return child ?? data.resolvedDir;
}

export function mergeDirectoryPage(
  previous: DirectoryEntry[],
  entries: DirectoryEntry[],
  offset: number,
) {
  const nextOffset = offset + entries.length;
  if (!offset) return { entries, nextOffset };
  const unique = new Map(previous.map((entry) => [entry.path, entry]));
  for (const entry of entries) unique.set(entry.path, entry);
  return { entries: [...unique.values()], nextOffset };
}

function metadata(entry?: DirectoryEntry): PickedFile | undefined {
  if (entry?.kind !== "file" || entry.size === undefined || entry.modifiedAt === undefined) return;
  const { name, path, size, modifiedAt } = entry;
  return { name, path, size, modifiedAt };
}

export function addFiles(files: PickedFile[], entries: DirectoryEntry[]) {
  const selected = new Map(files.map((file) => [file.path, file]));
  for (const entry of entries) {
    const file = metadata(entry);
    if (file) selected.set(file.path, file);
  }
  return [...selected.values()];
}

export async function confirmFiles(
  files: PickedFile[],
  inspect: (path: string) => Promise<DirectoryEntry | undefined>,
) {
  const confirmed: PickedFile[] = [];
  for (const { path } of files) {
    const file = metadata(await inspect(path));
    if (file?.path !== path)
      throw new ProblemError({ text: "Can’t find {path}.", params: { path } });
    confirmed.push(file);
  }
  return confirmed;
}

export function directoryBreadcrumbs(path: string): DirectoryEntry[] {
  const drive = /^[a-z]:[/\\]?/i.exec(path)?.[0];
  const share = /^(?:\\\\|\/\/)[^/\\]+[/\\][^/\\]+[/\\]?/.exec(path)?.[0];
  const windows = drive !== undefined || share !== undefined;
  const separator = windows && path.includes("\\") ? "\\" : "/";
  const prefix = drive ?? share ?? (path.startsWith("/") ? "/" : "");
  const root = drive && drive.length === 2 ? drive + separator : prefix;
  const parts = path
    .slice(prefix.length)
    .split(windows ? /[/\\]+/ : /\/+/)
    .filter(Boolean);
  let current = root;
  return [
    ...(root ? [{ name: root, path: root }] : []),
    ...parts.map((name) => {
      current += (current && !current.endsWith(separator) ? separator : "") + name;
      return { name, path: current };
    }),
  ];
}

export function filterDirectories(
  entries: readonly DirectoryEntry[],
  query: string,
): DirectoryEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter(({ name }) => name.toLowerCase().includes(needle));
}

export function directoryName(path: string): string {
  const trimmed = path.trim();
  if (/^[/\\]{2}[^/\\]*[/\\]?$/.test(trimmed)) return "";
  const crumbs = directoryBreadcrumbs(trimmed);
  const name = crumbs.at(-1)?.name ?? "";
  if (/^(?:\.{1,2}|~)$/.test(name)) return "";
  return crumbs.length === 1 ? (name.split(/[/\\]+/).findLast(Boolean) ?? "") : name;
}

const BROAD_DIRECTORY =
  /^(?:~|\/|\/root|\/(?:home|Users)\/[^/]+|[a-z]:|[a-z]:[/\\]Users[/\\][^/\\]+)[/\\]?$/i;

export const isBroadDirectory = (path: string) => BROAD_DIRECTORY.test(path.trim());

export function resolveProjectTitle(typed: string | undefined, directory: string): string {
  return typed?.trim() || directoryName(directory);
}

export function directoryProblems(error: unknown): ReadonlyMap<string, Problem> {
  if (!isApiError(error, "workspace_missing", "workspace_not_directory", "workspace_unreadable"))
    return new Map();
  return new Map(
    [error.error, ...(error.error.others ?? [])].flatMap((problem) =>
      problem.params?.path === undefined
        ? []
        : [[String(problem.params.path), describeApiProblem(problem)] as const],
    ),
  );
}
