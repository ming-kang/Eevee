import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DirectoryEntry, ListDirectoriesResponse } from "@eevee/protocol";

export type ListDirectoriesOptions = {
  readonly path?: string;
  readonly limit?: number;
  readonly recentWorkspaces?: readonly string[];
  readonly homeDir?: string;
};

async function isDirectoryPath(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export async function listDirectories(
  input?: ListDirectoriesOptions,
): Promise<ListDirectoriesResponse> {
  const homeDir = resolve(input?.homeDir?.trim() || homedir());
  const homeExists = await isDirectoryPath(homeDir);
  const limit = Math.min(Math.max(input?.limit ?? 80, 1), 200);

  const roots: DirectoryEntry[] = [];
  if (homeExists) {
    roots.push({ name: "~", path: homeDir });
  }

  let firstRecentParent: string | undefined;
  const seenParents = new Set<string>();
  for (const ws of input?.recentWorkspaces ?? []) {
    const trimmed = ws.trim();
    if (trimmed.length === 0) continue;
    const parent = dirname(resolve(trimmed));
    if (seenParents.has(parent)) continue;
    seenParents.add(parent);
    if (!(await isDirectoryPath(parent))) continue;
    if (firstRecentParent === undefined) {
      firstRecentParent = parent;
    }
    if (parent !== homeDir && roots.length < (homeExists ? 3 : 2)) {
      roots.push({ name: basename(parent) || parent, path: parent });
    }
  }

  const defaultStartDir = firstRecentParent ?? homeDir;
  const rawPath = input?.path?.trim() ?? "";

  let resolvedDir = defaultStartDir;
  let exactDirectory: string | null = null;
  let filterPrefix = "";

  if (rawPath.length === 0) {
    if (await isDirectoryPath(defaultStartDir)) {
      exactDirectory = defaultStartDir;
    }
  } else {
    let expandedPath = expandHomePath(rawPath, homeDir);
    if (/^[a-zA-Z]:$/.test(expandedPath)) {
      expandedPath = `${expandedPath}\\`;
    }
    const candidate = resolve(expandedPath);
    if (await isDirectoryPath(candidate)) {
      exactDirectory = candidate;
      resolvedDir = candidate;
    } else {
      const parentCandidate = dirname(candidate);
      const base = basename(candidate);
      if (await isDirectoryPath(parentCandidate)) {
        resolvedDir = parentCandidate;
        filterPrefix = base.toLowerCase();
      } else {
        resolvedDir = defaultStartDir;
      }
    }
  }

  const matchedNames: string[] = [];
  try {
    const dirents = await readdir(resolvedDir, { withFileTypes: true });
    for (const dirent of dirents) {
      const name = dirent.name;
      if (name.startsWith(".") && !filterPrefix.startsWith(".")) continue;
      if (name === "node_modules" && !filterPrefix.startsWith("node_modules")) continue;
      if (filterPrefix.length > 0 && !name.toLowerCase().includes(filterPrefix)) continue;

      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        isDir = await isDirectoryPath(join(resolvedDir, name));
      }
      if (isDir) {
        matchedNames.push(name);
      }
    }
  } catch {}

  matchedNames.sort((a, b) => {
    if (filterPrefix.length > 0) {
      const aStarts = a.toLowerCase().startsWith(filterPrefix);
      const bStarts = b.toLowerCase().startsWith(filterPrefix);
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
    }
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  });

  const entries: DirectoryEntry[] = matchedNames.slice(0, limit).map((name) => ({
    name,
    path: join(resolvedDir, name),
  }));

  const parent = dirname(resolvedDir);
  const parentDir = parent !== resolvedDir ? parent : null;

  return {
    resolvedDir,
    parentDir,
    exactDirectory,
    entries,
    roots,
  };
}
