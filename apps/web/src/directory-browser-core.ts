import type { DirectoryEntry } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { describeApiProblem, type Problem } from "./error-messages.ts";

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
