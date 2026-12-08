import { mkdir, opendir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  CreateDirectoryRequest,
  DirectoryEntry,
  ListDirectoriesResponse,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

export type ListDirectoriesOptions = {
  readonly path?: string;
  readonly q?: string;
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
    windowsDrives.map(async (path) =>
      (await isDirectoryPath(path)) ? { name: path, path } : undefined,
    ),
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
    throw new EngineError(400, "invalid_directory_name", "Enter a single valid folder name.");
  }
  const target = driveRoot(parent);
  if (!isAbsolute(target) || target.includes("\0")) {
    throw new EngineError(400, "invalid_directory_parent", "Choose an absolute parent directory.");
  }
  const canonical = await realpath(target).catch(() => undefined);
  if (canonical === undefined) {
    throw new EngineError(
      400,
      "invalid_directory_parent",
      "The parent directory is not browsable.",
    );
  }
  try {
    const directory = await opendir(canonical);
    await directory.close();
  } catch {
    throw new EngineError(
      400,
      "invalid_directory_parent",
      "The parent directory is not browsable.",
    );
  }
  const path = join(canonical, name);
  try {
    await mkdir(path);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
      throw new EngineError(409, "directory_exists", "A file or folder already has this name.");
    }
    throw new EngineError(
      400,
      "directory_create_failed",
      "Could not create a folder in this directory.",
    );
  }
  return { name, path };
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
  const recent: DirectoryEntry[] = [];
  const seenWorkspaces = new Set<string>();
  for (const ws of input?.recentWorkspaces ?? []) {
    const trimmed = ws.trim();
    if (trimmed.length === 0) continue;
    const workspace = resolve(driveRoot(trimmed));
    const key = process.platform === "win32" ? workspace.toLowerCase() : workspace;
    if (seenWorkspaces.has(key)) continue;
    seenWorkspaces.add(key);
    if (recent.length < 8 && (await isDirectoryPath(workspace))) {
      recent.push(await directoryEntry(basename(workspace) || workspace, workspace));
    }
    const parent = dirname(workspace);
    if (seenParents.has(parent)) continue;
    seenParents.add(parent);
    if (!(await isDirectoryPath(parent))) continue;
    if (firstRecentParent === undefined) {
      firstRecentParent = parent;
    }
    if (parent !== homeDir && roots.length < (homeExists ? 3 : 2)) {
      roots.push({ name: basename(parent) || parent, path: parent });
    }
    if (recent.length >= 8 && roots.length >= (homeExists ? 3 : 2)) break;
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
    const expandedPath = driveRoot(expandHomePath(rawPath, homeDir));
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
  const filter = input?.q?.trim().toLowerCase() || filterPrefix;

  const matchedNames: string[] = [];
  try {
    const dirents = await readdir(resolvedDir, { withFileTypes: true });
    const symlinkCandidates: string[] = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      if (name.startsWith(".") && !filter.startsWith(".")) continue;
      if (name === "node_modules" && !filter.startsWith("node_modules")) continue;
      if (filter.length > 0 && !name.toLowerCase().includes(filter)) continue;

      if (dirent.isDirectory()) {
        matchedNames.push(name);
      } else if (dirent.isSymbolicLink()) {
        symlinkCandidates.push(name);
      }
    }
    if (symlinkCandidates.length > 0) {
      const resolvedLinks = await Promise.all(
        symlinkCandidates.map(async (name) =>
          (await isDirectoryPath(join(resolvedDir, name))) ? name : undefined,
        ),
      );
      for (const name of resolvedLinks) {
        if (name !== undefined) matchedNames.push(name);
      }
    }
  } catch {}

  matchedNames.sort((a, b) => {
    if (filter.length > 0) {
      const aStarts = a.toLowerCase().startsWith(filter);
      const bStarts = b.toLowerCase().startsWith(filter);
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
    }
    return DIR_NAME_COLLATOR.compare(a, b);
  });

  const [entries, drives] = await Promise.all([
    Promise.all(
      matchedNames.slice(0, limit).map((name) => directoryEntry(name, join(resolvedDir, name))),
    ),
    process.platform === "win32" ? listWindowsDrives() : Promise.resolve(undefined),
  ]);

  const parent = dirname(resolvedDir);
  const parentDir = parent !== resolvedDir ? parent : null;

  return {
    resolvedDir,
    parentDir,
    exactDirectory,
    entries,
    roots,
    recent,
    ...(drives === undefined ? {} : { drives }),
  };
}
