import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { errorCode, errorMessage } from "@eevee/agent";
import type {
  CreateDirectoryRequest,
  DirectoryEntry,
  ListDirectoriesQuery,
  ListDirectoriesResponse,
} from "@eevee/protocol";
import { browsable, directoryPlaces, pathKey } from "./directory-places.ts";
import { EngineError } from "./engine-error.ts";

type ListDirectoriesOptions = ListDirectoriesQuery & {
  readonly recentWorkspaces?: readonly string[];
  readonly homeDir?: string;
};

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

async function directoryEntry(name: string, path: string): Promise<DirectoryEntry> {
  const git = await stat(join(path, ".git")).then(
    (info) => info.isDirectory() || info.isFile(),
    () => false,
  );
  return { name, path, ...(git ? { git: true } : {}) };
}

const DIR_NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

const windowsDrives = Array.from(
  { length: 26 },
  (_, index) => `${String.fromCharCode(65 + index)}:\\`,
);

const DRIVES_CACHE_TTL_MS = 30_000;
let cachedDrives: { readonly expiresAt: number; readonly drives: DirectoryEntry[] } | undefined;
let inflightDrives: Promise<DirectoryEntry[]> | undefined;

async function listWindowsDrives(): Promise<DirectoryEntry[]> {
  const now = Date.now();
  if (cachedDrives !== undefined && cachedDrives.expiresAt > now) {
    return cachedDrives.drives;
  }
  if (inflightDrives !== undefined) return inflightDrives;
  const run = Promise.all(
    windowsDrives.map(async (path) => ((await browsable(path)) ? { name: path, path } : undefined)),
  ).then((entries) => {
    const drives = entries.filter((entry): entry is DirectoryEntry => entry !== undefined);
    cachedDrives = { expiresAt: Date.now() + DRIVES_CACHE_TTL_MS, drives };
    return drives;
  });
  inflightDrives = run;
  try {
    return await run;
  } finally {
    if (inflightDrives === run) inflightDrives = undefined;
  }
}

function driveRoot(path: string): string {
  return process.platform === "win32" && /^[a-z]:$/i.test(path) ? `${path}\\` : path;
}

export async function createDirectory({
  parent,
  name,
}: CreateDirectoryRequest): Promise<DirectoryEntry> {
  if (
    !name ||
    name.trim() !== name ||
    name.endsWith(".") ||
    [...name].some((char) => (char.codePointAt(0) ?? 32) < 32 || '<>:"/\\|?*'.includes(char)) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(name)
  ) {
    throw new EngineError("directory_name_invalid", "Enter a single valid folder name.", {
      params: { name },
    });
  }
  const target = driveRoot(parent);
  if (!isAbsolute(target) || target.includes("\0")) {
    throw new EngineError("directory_unavailable", "Choose an absolute parent directory.", {
      params: { path: parent },
    });
  }
  let canonical: string;
  try {
    canonical = await realpath(target);
    await (await opendir(canonical)).close();
  } catch (error) {
    throw new EngineError("directory_unavailable", "The parent directory is not browsable.", {
      params: { path: parent },
      detail: errorMessage(error),
    });
  }
  const path = join(canonical, name);
  try {
    await mkdir(path);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new EngineError("directory_exists", "A file or folder already has this name.", {
        params: { name },
      });
    }
    throw new EngineError(
      "directory_create_failed",
      "Could not create a folder in this directory.",
      { params: { path: canonical }, detail: errorMessage(error) },
    );
  }
  return { name, path };
}

async function recentDirectories(workspaces: readonly string[]): Promise<DirectoryEntry[]> {
  const recent: DirectoryEntry[] = [];
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    const target = driveRoot(workspace);
    if (!isAbsolute(target)) continue;
    const path = resolve(target);
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (await browsable(path)) recent.push(await directoryEntry(basename(path) || path, path));
    if (recent.length === 8) break;
  }
  return recent;
}

async function entryStats(path: string): Promise<Stats> {
  const info = await lstat(path);
  if (!info.isSymbolicLink()) return info;
  const target = await stat(path);
  return target.isDirectory() ? target : info;
}

function fileEntry(path: string, info: Stats): DirectoryEntry {
  return { kind: "file", name: basename(path), path, size: info.size, modifiedAt: info.mtimeMs };
}

async function readEntries(dir: string, input: ListDirectoriesQuery) {
  const filter = input.q?.trim().toLowerCase() ?? "";
  const names = await readdir(dir, { withFileTypes: true });
  const matches: DirectoryEntry[] = [];
  const sort = input.sort ?? "name";
  const needsMetadata: string[] = [];
  for (const item of names) {
    const { name } = item;
    if (name.startsWith(".") && !filter.startsWith(".")) continue;
    if (!name.toLowerCase().includes(filter)) continue;
    if (!item.isDirectory() && !item.isSymbolicLink() && !(input.mode === "files" && item.isFile()))
      continue;
    if (item.isSymbolicLink() || sort === "modifiedAt" || (sort === "size" && item.isFile())) {
      needsMetadata.push(name);
    } else {
      matches.push({
        name,
        path: join(dir, name),
        kind: item.isDirectory() ? "directory" : "file",
      });
    }
  }
  const batchSize = 32;
  for (let i = 0; i < needsMetadata.length; i += batchSize) {
    const batch = await Promise.all(
      needsMetadata.slice(i, i + batchSize).map(async (name) => {
        const path = join(dir, name);
        const info = await entryStats(path).catch(() => undefined);
        if (info?.isDirectory())
          return { name, path, kind: "directory" as const, modifiedAt: info.mtimeMs };
        if (info?.isFile() && input.mode === "files") return fileEntry(path, info);
        return undefined;
      }),
    );
    for (const entry of batch) if (entry) matches.push(entry);
  }
  const direction = input.order === "desc" ? -1 : 1;
  matches.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    const delta = sort === "name" ? 0 : (a[sort] ?? 0) - (b[sort] ?? 0);
    return (
      direction *
      (delta ||
        DIR_NAME_COLLATOR.compare(a.name, b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    );
  });
  const start = input.offset ?? 0;
  const end = start + (input.limit ?? 80);
  const entries = await Promise.all(
    matches.slice(start, end).map(async (entry) => {
      if (entry.kind === "directory") {
        const modifiedAt =
          entry.modifiedAt ??
          (await stat(entry.path).then(
            (info) => info.mtimeMs,
            () => undefined,
          ));
        return { ...entry, modifiedAt, ...(await directoryEntry(entry.name, entry.path)) };
      }
      if (entry.size !== undefined) return entry;
      const info = await lstat(entry.path);
      if (!info.isFile()) throw new Error("ENOENT: File no longer available.");
      return fileEntry(entry.path, info);
    }),
  );
  return { entries, more: end < matches.length };
}

export async function listDirectories(
  input: ListDirectoriesOptions = {},
): Promise<ListDirectoriesResponse> {
  const home = resolve(input.homeDir ?? homedir());
  const raw = input.path || home;
  const expanded = driveRoot(expandHomePath(raw, home));
  try {
    if (!isAbsolute(expanded)) throw new Error("EINVAL: Choose an absolute path.");
    const target = resolve(expanded);
    const info = await entryStats(expanded);
    let file: DirectoryEntry | undefined;
    if (!info.isDirectory()) {
      if (input.mode !== "files" || !info.isFile())
        throw new Error("ENOTDIR: Expected a directory.");
      const handle = await open(
        target,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat();
        if (!opened.isFile()) throw new Error("EINVAL: Expected a regular file.");
        file = fileEntry(target, opened);
      } finally {
        await handle.close();
      }
    }
    const resolvedDir = file ? dirname(target) : target;
    const parent = dirname(resolvedDir);
    const result = {
      resolvedDir,
      parentDir: parent === resolvedDir ? null : parent,
      exactDirectory: file ? null : target,
      ...(file ? { file } : {}),
    };
    if (input.inspect) {
      if (!file) await (await opendir(target)).close();
      return { ...result, entries: [], more: false, roots: [] };
    }
    const [page, roots, recent, drives] = await Promise.all([
      readEntries(resolvedDir, input),
      directoryPlaces(home),
      recentDirectories(input.recentWorkspaces ?? []),
      process.platform === "win32" ? listWindowsDrives() : undefined,
    ]);
    const seen = new Set(roots.map((item) => pathKey(item.path)));
    return {
      ...result,
      ...page,
      roots,
      recent,
      ...(drives ? { drives: drives.filter((item) => !seen.has(pathKey(item.path))) } : {}),
    };
  } catch (error) {
    throw new EngineError("directory_unavailable", "The path is not browsable.", {
      params: { path: raw },
      detail: errorMessage(error),
    });
  }
}
