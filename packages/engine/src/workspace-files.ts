import type { Dirent, Stats } from "node:fs";
import { access, constants, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createIgnoreRule, errorCode, type IgnoreRule, isIgnoredByRules } from "@eevee/agent";
import type { ProjectFileTreeResponse, WorkspaceFile, WorkspaceTreeEntry } from "@eevee/protocol";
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
const MAX_DEPTH = 10;
const MAX_SCAN = 15_000;
const SCAN_CONCURRENCY = 12;
const WORKSPACE_INDEX_TTL_MS = 10_000;
const MAX_CACHED_WORKSPACES = 32;
const DEFAULT_SEARCH_LIMIT = 30;
const MAX_SEARCH_LIMIT = 100;
const MAX_TREE_ENTRIES = 1000;
const MAX_TREE_STAT_FILES = 200;
const TREE_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

const EXT_MIME: Readonly<Record<string, string>> = {
  c: "text/x-c",
  cc: "text/x-c++",
  cjs: "text/javascript",
  cpp: "text/x-c++",
  cs: "text/x-csharp",
  css: "text/css",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  go: "text/x-go",
  graphql: "text/x-graphql",
  h: "text/x-c",
  hpp: "text/x-c++",
  htm: "text/html",
  html: "text/html",
  ini: "text/plain",
  java: "text/x-java",
  js: "text/javascript",
  json: "application/json",
  jsonl: "application/jsonl",
  jsx: "text/jsx",
  kt: "text/x-kotlin",
  lock: "text/plain",
  log: "text/plain",
  lua: "text/x-lua",
  md: "text/markdown",
  mdx: "text/markdown",
  mjs: "text/javascript",
  mts: "text/typescript",
  php: "text/x-php",
  py: "text/x-python",
  rb: "text/x-ruby",
  rs: "text/x-rust",
  sh: "text/x-sh",
  sql: "text/x-sql",
  swift: "text/x-swift",
  toml: "text/x-toml",
  ts: "text/typescript",
  tsx: "text/tsx",
  txt: "text/plain",
  vue: "text/x-vue",
  xml: "text/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  zig: "text/x-zig",
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  pdf: "application/pdf",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  wasm: "application/wasm",
  zip: "application/zip",
};

export function mimeForPath(filePath: string): string {
  const ext = extname(filePath).slice(1).toLowerCase();
  return EXT_MIME[ext] ?? "application/octet-stream";
}

function isContainedIn(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function workspaceUnreadableError(targetPath: string, error: unknown): EngineError {
  const code = errorCode(error);
  const status = code === "EACCES" || code === "EPERM" ? 403 : 422;
  const detail = error instanceof Error ? error.message : String(error);
  return new EngineError(
    status,
    "workspace_unreadable",
    `Workspace path is unreadable: ${targetPath}`,
    detail,
  );
}

export async function resolveInsideWorkspace(root: string, relPath: string): Promise<string> {
  if (relPath.length === 0 || relPath.includes("\0") || isAbsolute(relPath)) {
    throw new EngineError(400, "invalid_path", `Invalid workspace file path: ${relPath}`);
  }
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, relPath);
  if (!isContainedIn(resolvedRoot, candidate)) {
    throw new EngineError(400, "invalid_path", `Path escapes workspace: ${relPath}`);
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
    throw new EngineError(404, "file_not_found", `Workspace file not found: ${relPath}`);
  }
  if (!isContainedIn(realRoot, realCandidate)) {
    throw new EngineError(400, "invalid_path", `Symlink escapes workspace: ${relPath}`);
  }
  return realCandidate;
}

type IndexedWorkspaceFile = {
  readonly relPath: string;
  readonly lowerRelPath: string;
  readonly name: string;
  readonly lowerName: string;
  readonly relDir: string;
  readonly depth: number;
  readonly absPath: string;
  readonly mimeType: string;
  size: number | undefined;
};

type CachedWorkspace = {
  readonly root: string;
  readonly rootName: string;
  readonly rootMtimeMs: number;
  readonly rootCtimeMs: number;
  readonly builtAt: number;
  readonly files: readonly IndexedWorkspaceFile[];
};

type SearchHit = {
  readonly entry: IndexedWorkspaceFile;
  readonly workspace: number;
  readonly dir: string;
  readonly label: string;
  readonly rank: number;
};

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

async function buildWorkspaceSnapshot(
  resolvedRoot: string,
  rootStat: Stats,
): Promise<CachedWorkspace> {
  const rootName = basename(resolvedRoot);
  let rootEntries: Dirent[];
  try {
    rootEntries = await readdir(resolvedRoot, { withFileTypes: true });
  } catch (error) {
    throw workspaceUnreadableError(resolvedRoot, error);
  }

  const files: IndexedWorkspaceFile[] = [];
  type PendingDir = {
    readonly dir: string;
    readonly relDir: string;
    readonly depth: number;
    readonly rules: readonly IgnoreRule[];
    readonly preloadedEntries?: readonly Dirent[];
  };
  let frontier: PendingDir[] = [
    { dir: resolvedRoot, relDir: "", depth: 0, rules: [], preloadedEntries: rootEntries },
  ];
  let scanned = 0;

  while (frontier.length > 0 && scanned < MAX_SCAN) {
    const batch = frontier;
    frontier = [];
    const nextLevels: PendingDir[][] = new Array(batch.length);

    let cursor = 0;
    const workerCount = Math.min(SCAN_CONCURRENCY, batch.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= batch.length || scanned >= MAX_SCAN) break;
        const current = batch[index];
        if (current === undefined || current.depth > MAX_DEPTH) continue;

        const entries =
          current.preloadedEntries ??
          (await readdir(current.dir, { withFileTypes: true }).catch(() => undefined));
        if (entries === undefined) continue;
        scanned += entries.length;

        const hasGitignore = entries.some((entry) => entry.name === ".gitignore" && entry.isFile());
        const dirIgnore = hasGitignore
          ? await readIgnoreRule(current.dir, current.relDir)
          : undefined;
        const rules = dirIgnore ? [...current.rules, dirIgnore] : current.rules;

        const subdirs: PendingDir[] = [];
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const relPath = current.relDir === "" ? entry.name : `${current.relDir}/${entry.name}`;
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            if (isIgnoredByRules(rules, relPath, true)) continue;
            if (current.depth + 1 <= MAX_DEPTH) {
              subdirs.push({
                dir: join(current.dir, entry.name),
                relDir: relPath,
                depth: current.depth + 1,
                rules,
              });
            }
            continue;
          }
          if (!entry.isFile()) continue;
          if (isIgnoredByRules(rules, relPath, false)) continue;

          files.push({
            relPath,
            lowerRelPath: relPath.toLowerCase(),
            name: entry.name,
            lowerName: entry.name.toLowerCase(),
            relDir: current.relDir,
            depth: current.depth,
            absPath: join(current.dir, entry.name),
            mimeType: mimeForPath(entry.name),
            size: undefined,
          });
        }
        nextLevels[index] = subdirs;
      }
    });

    await Promise.all(workers);
    for (const subdirs of nextLevels) {
      if (subdirs && subdirs.length > 0) frontier.push(...subdirs);
    }
  }

  return {
    root: resolvedRoot,
    rootName,
    rootMtimeMs: rootStat.mtimeMs,
    rootCtimeMs: rootStat.ctimeMs,
    builtAt: Date.now(),
    files,
  };
}

export class WorkspaceFileIndex {
  readonly #cache = new Map<string, CachedWorkspace>();
  readonly #inflight = new Map<string, Promise<CachedWorkspace>>();
  #generation = 0;

  get size(): number {
    return this.#cache.size;
  }

  clear(): void {
    this.#generation += 1;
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
    const indexes = await Promise.all(workspaces.map((root) => this.#getSnapshot(root)));
    const buckets: SearchHit[][] = [[], [], [], [], []];

    for (let workspace = 0; workspace < indexes.length; workspace += 1) {
      const index = indexes[workspace];
      if (index === undefined) continue;
      const lowerRootPrefix = prefixed ? `${index.rootName.toLowerCase()}/` : "";
      for (const entry of index.files) {
        const lowerLabel = prefixed
          ? `${lowerRootPrefix}${entry.lowerRelPath}`
          : entry.lowerRelPath;
        const rank = rankOf(entry.lowerName, lowerLabel, needle, needleTokens);
        if (rank === undefined) continue;
        const label = prefixed ? `${index.rootName}/${entry.relPath}` : entry.relPath;
        const dir = prefixed
          ? entry.relDir === ""
            ? index.rootName
            : `${index.rootName}/${entry.relDir}`
          : entry.relDir;
        buckets[rank]?.push({ entry, workspace, dir, label, rank });
      }
    }

    const compareHits = (a: SearchHit, b: SearchHit) =>
      a.entry.depth - b.entry.depth ||
      a.entry.name.length - b.entry.name.length ||
      FILE_LABEL_COLLATOR.compare(a.label, b.label);

    const selected: SearchHit[] = [];
    for (let rank = 0; rank < buckets.length && selected.length < clampedLimit; rank += 1) {
      const bucket = buckets[rank];
      if (bucket === undefined || bucket.length === 0) continue;
      bucket.sort(compareHits);
      const remaining = clampedLimit - selected.length;
      if (bucket.length <= remaining) {
        selected.push(...bucket);
      } else {
        for (let i = 0; i < remaining; i += 1) {
          const hit = bucket[i];
          if (hit !== undefined) selected.push(hit);
        }
      }
    }
    return Promise.all(
      selected.map(async (hit) => {
        let size = hit.entry.size;
        if (size === undefined) {
          size = await stat(hit.entry.absPath)
            .then((info) => info.size)
            .catch(() => 0);
          hit.entry.size = size;
        }
        return {
          workspace: hit.workspace,
          path: hit.entry.relPath,
          name: hit.entry.name,
          dir: hit.dir,
          label: hit.label,
          mimeType: hit.entry.mimeType,
          size,
        };
      }),
    );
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

  async #verifyReadableRoot(resolvedRoot: string): Promise<Stats> {
    let rootStat: Stats;
    try {
      rootStat = await stat(resolvedRoot);
    } catch (error) {
      this.#cache.delete(resolvedRoot);
      throw workspaceUnreadableError(resolvedRoot, error);
    }
    if (!rootStat.isDirectory()) {
      this.#cache.delete(resolvedRoot);
      throw workspaceUnreadableError(resolvedRoot, new Error("ENOTDIR: not a directory"));
    }
    try {
      await access(resolvedRoot, constants.R_OK);
    } catch (error) {
      this.#cache.delete(resolvedRoot);
      throw workspaceUnreadableError(resolvedRoot, error);
    }
    return rootStat;
  }

  async #getSnapshot(root: string): Promise<CachedWorkspace> {
    const resolvedRoot = resolve(root);
    const rootStat = await this.#verifyReadableRoot(resolvedRoot);
    const cached = this.#cache.get(resolvedRoot);
    if (
      cached !== undefined &&
      Date.now() - cached.builtAt < WORKSPACE_INDEX_TTL_MS &&
      cached.rootMtimeMs === rootStat.mtimeMs &&
      cached.rootCtimeMs === rootStat.ctimeMs
    ) {
      return cached;
    }

    const inflight = this.#inflight.get(resolvedRoot);
    if (inflight !== undefined) return inflight;

    const generation = this.#generation;
    const task = buildWorkspaceSnapshot(resolvedRoot, rootStat)
      .then((snapshot) => {
        if (this.#generation === generation) {
          this.#put(resolvedRoot, snapshot);
        }
        return snapshot;
      })
      .finally(() => {
        if (this.#inflight.get(resolvedRoot) === task) {
          this.#inflight.delete(resolvedRoot);
        }
      });
    this.#inflight.set(resolvedRoot, task);
    return task;
  }
}

export async function searchWorkspaceFiles(
  workspaces: readonly string[],
  query = "",
  limit = DEFAULT_SEARCH_LIMIT,
): Promise<WorkspaceFile[]> {
  return new WorkspaceFileIndex().search(workspaces, query, limit);
}

function normalizeTreeDir(dir: string): string {
  const normalized = dir.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized === "") return "";
  if (
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    isAbsolute(normalized)
  ) {
    throw new EngineError(400, "invalid_path", `Invalid workspace directory path: ${dir}`);
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new EngineError(400, "invalid_path", `Invalid workspace directory path: ${dir}`);
    }
  }
  return normalized;
}

function compareTreeName(a: string, b: string): number {
  return TREE_NAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export async function listWorkspaceDirectory(
  workspaces: readonly string[],
  workspace: number,
  dir = "",
): Promise<ProjectFileTreeResponse> {
  const root = workspaces[workspace];
  if (root === undefined) {
    throw new EngineError(400, "invalid_workspace", `Unknown workspace index ${workspace}`);
  }

  const normalizedDir = normalizeTreeDir(dir);
  const resolvedRoot = resolve(root);

  let realRoot: string;
  try {
    const rootStat = await stat(resolvedRoot);
    if (!rootStat.isDirectory()) {
      throw workspaceUnreadableError(resolvedRoot, new Error("ENOTDIR: not a directory"));
    }
    await access(resolvedRoot, constants.R_OK);
    realRoot = await realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof EngineError) throw error;
    throw workspaceUnreadableError(resolvedRoot, error);
  }

  const realTarget =
    normalizedDir === "" ? realRoot : await resolveInsideWorkspace(resolvedRoot, normalizedDir);

  if (normalizedDir !== "") {
    let targetStat: Stats;
    try {
      targetStat = await stat(realTarget);
    } catch (error) {
      throw workspaceUnreadableError(realTarget, error);
    }
    if (!targetStat.isDirectory()) {
      throw new EngineError(400, "invalid_path", `Workspace path is not a directory: ${dir}`);
    }
  }

  const segments = normalizedDir === "" ? [] : normalizedDir.split("/");
  const ancestorDirs: { readonly abs: string; readonly rel: string }[] = [
    { abs: realRoot, rel: "" },
  ];
  let relAcc = "";
  for (const segment of segments) {
    relAcc = relAcc === "" ? segment : `${relAcc}/${segment}`;
    ancestorDirs.push({ abs: join(realRoot, relAcc), rel: relAcc });
  }

  const [rawEntries, ignoreRulesRaw] = await Promise.all([
    readdir(realTarget, { withFileTypes: true }).catch((error: unknown) => {
      throw workspaceUnreadableError(realTarget, error);
    }),
    Promise.all(ancestorDirs.map(({ abs, rel }) => readIgnoreRule(abs, rel))),
  ]);

  const rules: IgnoreRule[] = [];
  for (const rule of ignoreRulesRaw) {
    if (rule) rules.push(rule);
  }

  const prefixed = workspaces.length > 1;
  const rootName = basename(resolvedRoot);
  const displayDir = prefixed
    ? normalizedDir === ""
      ? rootName
      : `${rootName}/${normalizedDir}`
    : normalizedDir;

  type PendingFolder = {
    readonly name: string;
    readonly path: string;
    readonly ignored: boolean;
  };
  type PendingFile = {
    readonly name: string;
    readonly path: string;
    readonly absPath: string;
    readonly mimeType: string;
    readonly ignored: boolean;
  };

  const folders: PendingFolder[] = [];
  const files: PendingFile[] = [];

  const symlinks: Dirent[] = [];
  for (const entry of rawEntries) {
    if (entry.name === ".git") continue;
    const relPath = normalizedDir === "" ? entry.name : `${normalizedDir}/${entry.name}`;
    if (entry.isDirectory()) {
      const ignored = entry.name === "node_modules" || isIgnoredByRules(rules, relPath, true);
      folders.push({ name: entry.name, path: relPath, ignored });
    } else if (entry.isFile()) {
      const ignored = isIgnoredByRules(rules, relPath, false);
      files.push({
        name: entry.name,
        path: relPath,
        absPath: join(realTarget, entry.name),
        mimeType: mimeForPath(entry.name),
        ignored,
      });
    } else if (entry.isSymbolicLink()) {
      symlinks.push(entry);
    }
  }

  if (symlinks.length > 0) {
    const resolvedLinks = await Promise.all(
      symlinks.map(async (entry) => {
        const candidate = join(realTarget, entry.name);
        try {
          const resolved = await realpath(candidate);
          if (!isContainedIn(realRoot, resolved)) return undefined;
          const info = await stat(resolved);
          return { entry, info, absPath: resolved };
        } catch {
          return undefined;
        }
      }),
    );
    for (const item of resolvedLinks) {
      if (!item) continue;
      const relPath =
        normalizedDir === "" ? item.entry.name : `${normalizedDir}/${item.entry.name}`;
      if (item.info.isDirectory()) {
        const ignored =
          item.entry.name === "node_modules" || isIgnoredByRules(rules, relPath, true);
        folders.push({ name: item.entry.name, path: relPath, ignored });
      } else if (item.info.isFile()) {
        const ignored = isIgnoredByRules(rules, relPath, false);
        files.push({
          name: item.entry.name,
          path: relPath,
          absPath: item.absPath,
          mimeType: mimeForPath(item.entry.name),
          ignored,
        });
      }
    }
  }

  folders.sort((a, b) => compareTreeName(a.name, b.name));
  files.sort((a, b) => compareTreeName(a.name, b.name));

  const total = folders.length + files.length;
  const truncated = total > MAX_TREE_ENTRIES;

  const selectedFolders = folders.slice(0, MAX_TREE_ENTRIES);
  const remainingSlots = Math.max(0, MAX_TREE_ENTRIES - selectedFolders.length);
  const selectedFiles = files.slice(0, remainingSlots);

  const sizes =
    selectedFiles.length <= MAX_TREE_STAT_FILES
      ? await Promise.all(
          selectedFiles.map((file) =>
            stat(file.absPath)
              .then((info) => info.size)
              .catch(() => 0),
          ),
        )
      : undefined;

  const entries: WorkspaceTreeEntry[] = [];
  for (const folder of selectedFolders) {
    entries.push({
      kind: "folder",
      workspace,
      path: folder.path,
      name: folder.name,
      ...(folder.ignored ? { ignored: true } : {}),
    });
  }
  for (let i = 0; i < selectedFiles.length; i++) {
    const file = selectedFiles[i];
    if (!file) continue;
    entries.push({
      kind: "file",
      workspace,
      path: file.path,
      name: file.name,
      dir: displayDir,
      label: prefixed ? `${rootName}/${file.path}` : file.path,
      mimeType: file.mimeType,
      size: sizes?.[i] ?? 0,
      ...(file.ignored ? { ignored: true } : {}),
    });
  }

  return {
    workspace,
    dir: normalizedDir,
    entries,
    truncated,
    total,
  };
}
