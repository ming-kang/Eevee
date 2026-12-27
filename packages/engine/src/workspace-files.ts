import type { Stats } from "node:fs";
import { access, constants, lstat, opendir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createIgnoreRule,
  errorCode,
  errorMessage,
  type IgnoreRule,
  isIgnoredByRules,
} from "@eevee/agent";
import { type WorkspaceFileRef, workspacePathCandidates } from "@eevee/core";
import {
  mimeForFilename,
  type ProjectFileTreeResponse,
  type ResolveProjectFileResponse,
  type WorkspaceFile,
  type WorkspaceKey,
  workspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".idea",
  ".vscode",
]);
const MAX_DEPTH = 12;
const MAX_SCAN = 30_000;
const MAX_TREE_PATHS = 25_000;
const MAX_HIDDEN_DIRS = 50;
const SCAN_CONCURRENCY = 12;
const WORKSPACE_INDEX_TTL_MS = 10_000;
const MAX_CACHED_WORKSPACES = 32;
const DEFAULT_SEARCH_LIMIT = 30;
const MAX_SEARCH_LIMIT = 100;
const TREE_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

export function isContainedIn(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function workspaceUnreadableError(targetPath: string, error: unknown): EngineError {
  return new EngineError("workspace_unreadable", `Workspace path is unreadable: ${targetPath}`, {
    params: { path: targetPath },
    detail: errorMessage(error),
  });
}

export function outsideWorkspace(message: string, path: string): EngineError {
  return new EngineError("path_outside_workspace", message, { params: { path } });
}

export function fileNotFound(path: string): EngineError {
  return new EngineError("file_not_found", `Workspace file not found: ${path}`, {
    params: { path },
  });
}

export function requireWorkspace(workspaces: readonly string[], key: string): string {
  const root = workspaceRoot(workspaces, key);
  if (root === undefined) throw new EngineError("workspace_not_found", "Unknown workspace");
  return root;
}

export async function resolveInsideWorkspace(root: string, relPath: string): Promise<string> {
  if (relPath.length === 0 || relPath.includes("\0") || isAbsolute(relPath)) {
    throw outsideWorkspace(`Invalid workspace file path: ${relPath}`, relPath);
  }
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, relPath);
  if (!isContainedIn(resolvedRoot, candidate)) {
    throw outsideWorkspace(`Path escapes workspace: ${relPath}`, relPath);
  }
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (error) {
    throw workspaceUnreadableError(resolvedRoot, error);
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch (error) {
    const code = errorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      throw workspaceUnreadableError(candidate, error);
    }
    throw fileNotFound(relPath);
  }
  if (!isContainedIn(realRoot, realCandidate)) {
    throw outsideWorkspace(`Symlink escapes workspace: ${relPath}`, relPath);
  }
  return realCandidate;
}

export async function resolveWorkspaceRef(
  workspaces: readonly string[],
  ref: WorkspaceFileRef,
  isDeleted?: (root: string, path: string) => Promise<boolean>,
): Promise<ResolveProjectFileResponse> {
  const roots =
    ref.workspace === undefined ? workspaces : workspaces.filter((root) => root === ref.workspace);
  for (const candidate of workspacePathCandidates(roots, ref)) {
    const workspace = workspaceKey(candidate.workspace);
    const found = await resolveInsideWorkspace(candidate.workspace, candidate.path)
      .then((path) => stat(path))
      .catch(() => undefined);
    if (found?.isDirectory()) return { directory: { workspace, path: candidate.path } };
    if (found ? !found.isFile() : !(await isDeleted?.(candidate.workspace, candidate.path)))
      continue;
    const name = basename(candidate.path);
    const label =
      workspaces.length > 1
        ? `${basename(resolve(candidate.workspace))}/${candidate.path}`
        : candidate.path;
    const file = {
      workspace,
      path: candidate.path,
      name,
      dir: label.slice(0, Math.max(0, label.length - name.length - 1)),
      label,
      mimeType: mimeForFilename(basename(candidate.path)),
      size: found?.size ?? 0,
    };
    return { file };
  }
  throw fileNotFound(ref.path);
}

type IndexedWorkspaceFile = {
  readonly relPath: string;
  readonly lowerRelPath: string;
  readonly name: string;
  readonly lowerName: string;
  readonly relDir: string;
  readonly depth: number;
  readonly absDir: string;
  readonly symlinkTarget: string | undefined;
  size: number | undefined;
};

type CachedWorkspace = {
  readonly root: string;
  readonly rootName: string;
  readonly rootMtimeMs: number;
  readonly rootCtimeMs: number;
  readonly builtAt: number;
  readonly files: readonly IndexedWorkspaceFile[];
  readonly treePaths: readonly string[];
  readonly truncated: boolean;
  readonly total: number;
  readonly hidden: readonly string[];
};

type SearchHit = {
  readonly entry: IndexedWorkspaceFile;
  readonly workspace: WorkspaceKey;
  readonly label: string;
  readonly rank: number;
};

function compareHits(a: SearchHit, b: SearchHit): number {
  return (
    a.rank - b.rank ||
    a.entry.depth - b.entry.depth ||
    a.entry.name.length - b.entry.name.length ||
    FILE_LABEL_COLLATOR.compare(a.label, b.label)
  );
}

function selectHit(hits: SearchHit[], hit: SearchHit, limit: number): void {
  const last = hits.at(-1);
  if (hits.length === limit && last !== undefined && compareHits(hit, last) >= 0) return;
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = hits[mid];
    if (candidate !== undefined && compareHits(hit, candidate) < 0) hi = mid;
    else lo = mid + 1;
  }
  hits.splice(lo, 0, hit);
  if (hits.length > limit) hits.pop();
}

async function readIgnoreRule(dir: string, relBase: string): Promise<IgnoreRule | undefined> {
  try {
    const raw = await readFile(join(dir, ".gitignore"), "utf8");
    return createIgnoreRule(relBase, raw);
  } catch {
    return undefined;
  }
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack.charCodeAt(hi) === needle.charCodeAt(ni)) ni += 1;
  }
  return ni === needle.length;
}

const FILE_LABEL_COLLATOR = new Intl.Collator();

function rankOf(
  lowerName: string,
  lowerLabel: string,
  needle: string,
  needleTokens: readonly string[] | undefined,
): number | undefined {
  if (needle === "") return 1;
  if (lowerName.startsWith(needle)) return 0;
  if (lowerName.includes(needle)) return 1;
  if (lowerLabel.includes(needle)) return 2;
  if (needle.length >= 2) {
    if (needleTokens !== undefined) {
      return needleTokens.length > 0 && needleTokens.every((tok) => lowerLabel.includes(tok))
        ? 3
        : undefined;
    }
    if (isSubsequence(needle, lowerName)) return 3;
    if (isSubsequence(needle, lowerLabel)) return 4;
  }
  return undefined;
}

function compareTreePath(a: string, b: string): number {
  return TREE_NAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

async function buildWorkspaceSnapshot(
  resolvedRoot: string,
  rootStat: Stats,
  limits: { readonly maxScan: number; readonly maxTreePaths: number },
): Promise<CachedWorkspace> {
  const rootName = basename(resolvedRoot);
  let realRoot: string;
  let rootDir: Awaited<ReturnType<typeof opendir>>;
  try {
    realRoot = await realpath(resolvedRoot);
    rootDir = await opendir(resolvedRoot);
  } catch (error) {
    throw workspaceUnreadableError(resolvedRoot, error);
  }

  const files: IndexedWorkspaceFile[] = [];
  const emptyDirs: string[] = [];
  const hidden: string[] = [];
  const visitedRealDirs = new Set<string>([realRoot]);

  type PendingDir = {
    readonly dir: string;
    readonly relDir: string;
    readonly depth: number;
    readonly rules: readonly IgnoreRule[];
    readonly opened?: Awaited<ReturnType<typeof opendir>>;
  };
  let frontier: PendingDir[] = [
    { dir: resolvedRoot, relDir: "", depth: 0, rules: [], opened: rootDir },
  ];
  let scanned = 0;
  let scanCapped = false;

  while (frontier.length > 0 && scanned < limits.maxScan) {
    const batch = frontier;
    frontier = [];
    const nextLevels: PendingDir[][] = new Array(batch.length);

    let cursor = 0;
    const workerCount = Math.min(SCAN_CONCURRENCY, batch.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= batch.length) break;
        if (scanned >= limits.maxScan) {
          scanCapped = true;
          break;
        }
        const current = batch[index];
        if (current === undefined || current.depth > MAX_DEPTH) continue;

        const dir = current.opened ?? (await opendir(current.dir).catch(() => undefined));
        if (dir === undefined) continue;
        const entries = [];
        let directoryCapped = false;
        try {
          while (true) {
            const entry = await dir.read();
            if (entry === null) break;
            if (scanned >= limits.maxScan) {
              directoryCapped = true;
              break;
            }
            scanned += 1;
            entries.push(entry);
          }
        } catch (error) {
          if (current.opened) throw workspaceUnreadableError(resolvedRoot, error);
          scanCapped = true;
          continue;
        } finally {
          await dir.close();
        }
        if (directoryCapped) scanCapped = true;
        const hasGitignore =
          entries.some((entry) => entry.name === ".gitignore" && entry.isFile()) ||
          (directoryCapped &&
            (await lstat(join(current.dir, ".gitignore")).catch(() => undefined))?.isFile() ===
              true);
        const dirIgnore = hasGitignore
          ? await readIgnoreRule(current.dir, current.relDir)
          : undefined;
        const rules = dirIgnore ? [...current.rules, dirIgnore] : current.rules;

        const subdirs: PendingDir[] = [];
        const symlinks = [];
        let visibleChildCount = 0;
        const pathOf = (name: string) =>
          current.relDir === "" ? name : `${current.relDir}/${name}`;
        const addDirectory = (dir: string, relDir: string) => {
          visibleChildCount += 1;
          if (current.depth + 1 <= MAX_DEPTH) {
            subdirs.push({ dir, relDir, depth: current.depth + 1, rules });
          } else {
            scanCapped = true;
          }
        };
        const addFile = (name: string, relPath: string, symlinkTarget?: string) => {
          if (isIgnoredByRules(rules, relPath, false)) return;
          visibleChildCount += 1;
          files.push({
            relPath,
            lowerRelPath: relPath.toLowerCase(),
            name,
            lowerName: name.toLowerCase(),
            relDir: current.relDir,
            depth: current.depth,
            absDir: current.dir,
            symlinkTarget,
            size: undefined,
          });
        };

        for (const entry of entries) {
          if (entry.name === ".git") continue;
          const relPath = pathOf(entry.name);
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name) || isIgnoredByRules(rules, relPath, true)) {
              hidden.push(relPath);
              continue;
            }
            addDirectory(join(current.dir, entry.name), relPath);
            continue;
          }
          if (entry.isFile()) {
            addFile(entry.name, relPath);
            continue;
          }
          if (entry.isSymbolicLink()) {
            symlinks.push(entry);
          }
        }

        for (const entry of symlinks) {
          let absPath: string;
          let info: Stats;
          try {
            absPath = await realpath(join(current.dir, entry.name));
            if (!isContainedIn(realRoot, absPath)) continue;
            info = await stat(absPath);
          } catch {
            continue;
          }
          const relPath = pathOf(entry.name);
          if (info.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            if (isIgnoredByRules(rules, relPath, true)) continue;
            if (visitedRealDirs.has(absPath)) continue;
            visitedRealDirs.add(absPath);
            addDirectory(absPath, relPath);
          } else if (info.isFile()) {
            addFile(entry.name, relPath, absPath);
          }
        }

        if (!directoryCapped && visibleChildCount === 0 && current.relDir !== "") {
          emptyDirs.push(`${current.relDir}/`);
        }

        nextLevels[index] = subdirs;
      }
    });

    await Promise.all(workers);
    for (const subdirs of nextLevels) {
      if (subdirs && subdirs.length > 0) frontier.push(...subdirs);
    }
  }

  if (frontier.length > 0) scanCapped = true;

  const allPaths = files.map((file) => file.relPath);
  for (const dir of emptyDirs) allPaths.push(dir);
  allPaths.sort(compareTreePath);

  const total = allPaths.length;
  const truncated = scanCapped || total > limits.maxTreePaths;
  const treePaths = total > limits.maxTreePaths ? allPaths.slice(0, limits.maxTreePaths) : allPaths;

  return {
    root: resolvedRoot,
    rootName,
    rootMtimeMs: rootStat.mtimeMs,
    rootCtimeMs: rootStat.ctimeMs,
    builtAt: Date.now(),
    files,
    treePaths,
    truncated,
    total,
    hidden: hidden.sort(compareTreePath).slice(0, MAX_HIDDEN_DIRS),
  };
}

type WorkspaceFileIndexOptions = {
  readonly maxScan?: number;
  readonly maxTreePaths?: number;
};

export class WorkspaceFileIndex {
  readonly #maxScan: number;
  readonly #maxTreePaths: number;
  readonly #cache = new Map<string, CachedWorkspace>();
  readonly #inflight = new Map<string, { refresh: boolean; task: Promise<CachedWorkspace> }>();

  constructor(options: WorkspaceFileIndexOptions = {}) {
    this.#maxScan = options.maxScan ?? MAX_SCAN;
    this.#maxTreePaths = options.maxTreePaths ?? MAX_TREE_PATHS;
  }

  get size(): number {
    return this.#cache.size;
  }

  clear(): void {
    this.#cache.clear();
    this.#inflight.clear();
  }

  async search(
    workspaces: readonly string[],
    query = "",
    limit = DEFAULT_SEARCH_LIMIT,
  ): Promise<WorkspaceFile[]> {
    const clampedLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(limit)));
    const needle = query
      .trim()
      .toLowerCase()
      .replace(/^[./\\]+/, "")
      .replaceAll("\\", "/");
    const needleTokens =
      needle.length >= 2 && needle.includes(" ") ? needle.split(/\s+/).filter(Boolean) : undefined;
    const prefixed = workspaces.length > 1;
    const indexes = await Promise.all(
      workspaces.map(async (root) => ({
        workspace: workspaceKey(root),
        index: await this.#getSnapshot(root),
      })),
    );
    const selected: SearchHit[] = [];

    for (const { workspace, index } of indexes) {
      const lowerRootPrefix = prefixed ? `${index.rootName.toLowerCase()}/` : "";
      for (const entry of index.files) {
        const lowerLabel = prefixed
          ? `${lowerRootPrefix}${entry.lowerRelPath}`
          : entry.lowerRelPath;
        const rank = rankOf(entry.lowerName, lowerLabel, needle, needleTokens);
        if (rank === undefined) continue;
        const label = prefixed ? `${index.rootName}/${entry.relPath}` : entry.relPath;
        selectHit(selected, { entry, workspace, label, rank }, clampedLimit);
      }
    }
    return Promise.all(
      selected.map(async (hit) => {
        let size = hit.entry.size;
        if (size === undefined) {
          const path = hit.entry.symlinkTarget ?? join(hit.entry.absDir, hit.entry.name);
          size = await stat(path)
            .then((info) => info.size)
            .catch(() => 0);
          hit.entry.size = size;
        }
        return {
          workspace: hit.workspace,
          path: hit.entry.relPath,
          name: hit.entry.name,
          dir: prefixed ? hit.label.slice(0, -(hit.entry.name.length + 1)) : hit.entry.relDir,
          label: hit.label,
          mimeType: mimeForFilename(hit.entry.name),
          size,
        };
      }),
    );
  }

  invalidate(workspaces: readonly string[]): void {
    for (const root of workspaces) {
      const resolvedRoot = resolve(root);
      this.#cache.delete(resolvedRoot);
      this.#inflight.delete(resolvedRoot);
    }
  }

  async listTree(
    workspaces: readonly string[],
    opts?: { readonly workspace?: WorkspaceKey; readonly refresh?: boolean },
  ): Promise<ProjectFileTreeResponse> {
    const selected =
      opts?.workspace === undefined ? workspaces : [requireWorkspace(workspaces, opts.workspace)];

    const snapshots = await Promise.all(
      selected.map(async (root) => {
        const snapshot = await this.#getSnapshot(root, opts?.refresh);
        return {
          workspace: workspaceKey(root),
          rootName: snapshot.rootName,
          paths: [...snapshot.treePaths],
          truncated: snapshot.truncated,
          total: snapshot.total,
          hidden: [...snapshot.hidden],
        };
      }),
    );

    return { workspaces: snapshots };
  }

  #put(key: string, snapshot: CachedWorkspace): void {
    this.#cache.delete(key);
    this.#cache.set(key, snapshot);
    while (this.#cache.size > MAX_CACHED_WORKSPACES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  async #getSnapshot(root: string, refresh = false): Promise<CachedWorkspace> {
    const key = resolve(root);
    const active = this.#inflight.get(key);
    if (active && (!refresh || active.refresh)) return active.task;
    if (refresh) this.#cache.delete(key);
    const cached = this.#cache.get(key);
    const scan = { refresh, task: this.#readSnapshot(key, cached) };
    this.#inflight.set(key, scan);
    let snapshot: CachedWorkspace | undefined;
    try {
      snapshot = await scan.task;
      return snapshot;
    } finally {
      if (this.#inflight.get(key) === scan) {
        this.#inflight.delete(key);
        if (snapshot === undefined) this.#cache.delete(key);
        else if (snapshot !== cached) this.#put(key, snapshot);
      }
    }
  }

  async #readSnapshot(
    resolvedRoot: string,
    cached: CachedWorkspace | undefined,
  ): Promise<CachedWorkspace> {
    let rootStat: Stats;
    try {
      rootStat = await stat(resolvedRoot);
      if (!rootStat.isDirectory()) throw new Error("ENOTDIR: not a directory");
      await access(resolvedRoot, constants.R_OK);
    } catch (error) {
      throw workspaceUnreadableError(resolvedRoot, error);
    }
    if (
      cached !== undefined &&
      Date.now() - cached.builtAt < WORKSPACE_INDEX_TTL_MS &&
      cached.rootMtimeMs === rootStat.mtimeMs &&
      cached.rootCtimeMs === rootStat.ctimeMs
    ) {
      return cached;
    }
    return buildWorkspaceSnapshot(resolvedRoot, rootStat, {
      maxScan: this.#maxScan,
      maxTreePaths: this.#maxTreePaths,
    });
  }
}
