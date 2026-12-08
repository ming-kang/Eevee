import type { GitFileStatusCode, ProjectSummary, WorkspaceFile } from "@eevee/protocol";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  LocateFixed,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import {
  ancestorDirs,
  buildGitChangedTree,
  type DirectorySnapshot,
  type FlatTreeRow,
  flattenChangedWorkspaceTree,
  flattenLazyWorkspaceTree,
  splitFilePath,
  treeDirKey,
  type WorkspaceGitInfo,
} from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { previewKind } from "./preview.ts";
import { Select } from "./select.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const FILE_LIMIT = 100;
const ROW_HEIGHT = 30;
const VIRTUALIZE_THRESHOLD = 80;
const OVERSCAN = 14;
const MAX_AUTO_COMPACT_DEPTH = 6;

const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

function FileIcon({ mimeType, name }: { mimeType: string; name: string }) {
  const kind = previewKind(mimeType);
  if (kind === "image") return <FileImage aria-hidden="true" />;
  if (kind === "spreadsheet" || kind === "table") return <FileSpreadsheet aria-hidden="true" />;
  if (mimeType === "application/json" || mimeType === "application/jsonl" || name.endsWith(".json"))
    return <FileJson aria-hidden="true" />;
  if (
    mimeType.startsWith("text/x-") ||
    mimeType === "text/typescript" ||
    mimeType === "text/tsx" ||
    mimeType === "text/javascript" ||
    mimeType === "text/jsx" ||
    mimeType === "text/css" ||
    mimeType === "text/html" ||
    mimeType === "text/xml" ||
    mimeType === "text/yaml"
  ) {
    return <FileCode2 aria-hidden="true" />;
  }
  if (kind === "download") return <File aria-hidden="true" />;
  return <FileText aria-hidden="true" />;
}

const SearchFileRow = memo(function SearchFileRow({
  file,
  name,
  directory,
  gitStatus,
  active,
  open,
}: {
  file: WorkspaceFile;
  name: string;
  directory?: string;
  gitStatus?: GitFileStatusCode;
  active: boolean;
  open: (file: WorkspaceFile) => void;
}) {
  return (
    <button
      type="button"
      className="row file-row"
      title={file.path}
      aria-current={active || undefined}
      onClick={() => open(file)}
    >
      <FileIcon mimeType={file.mimeType} name={name} />
      <span className="min-w-0 grow">
        <span className="block truncate">{name}</span>
        {directory && <span className="file-result-path truncate">{directory}</span>}
      </span>
      {gitStatus && (
        <span className="git-badge" data-git={gitStatus}>
          {gitStatus}
        </span>
      )}
    </button>
  );
});

const TreeRowItem = memo(function TreeRowItem({
  row,
  active,
  focused,
  onToggleRoot,
  onToggleFolder,
  onOpenFile,
  onFocusRow,
}: {
  row: FlatTreeRow;
  active: boolean;
  focused: boolean;
  onToggleRoot: (workspace: number) => void;
  onToggleFolder: (workspace: number, path: string) => void;
  onOpenFile: (file: WorkspaceFile) => void;
  onFocusRow: (key: string) => void;
}) {
  const { t } = useI18n();
  const style = { "--tree-depth": row.depth } as CSSProperties;

  if (row.kind === "notice") {
    const label =
      row.kindNotice === "loading"
        ? t("Loading…")
        : row.kindNotice === "empty"
          ? t("Empty folder.")
          : row.kindNotice === "truncated"
            ? t("Showing first {shown} of {total} items.", {
                shown: row.shown ?? 0,
                total: row.total ?? 0,
              })
            : (row.text ?? "");
    return (
      <div
        className={row.kindNotice === "error" ? "file-tree-notice is-error" : "file-tree-notice"}
        style={style}
        data-tree-key={row.key}
      >
        <span className="truncate">{label}</span>
      </div>
    );
  }

  if (row.kind === "root") {
    const Chevron = row.expanded ? ChevronDown : ChevronRight;
    const Icon = row.expanded ? FolderOpen : Folder;
    return (
      <button
        type="button"
        role="treeitem"
        className="row file-tree-row file-folder file-root-row"
        style={style}
        title={row.directory}
        aria-expanded={row.expanded}
        aria-level={1}
        tabIndex={focused ? 0 : -1}
        data-tree-key={row.key}
        onFocus={() => onFocusRow(row.key)}
        onClick={() => {
          onFocusRow(row.key);
          onToggleRoot(row.workspace);
        }}
      >
        <Chevron aria-hidden="true" />
        <Icon aria-hidden="true" />
        <span className="truncate">{row.name}</span>
        {row.loading && (
          <RefreshCw className="file-tree-spin motion-safe:animate-spin" aria-hidden="true" />
        )}
        {row.hasChanges && <span className="git-folder-dot" aria-hidden="true" />}
      </button>
    );
  }

  if (row.kind === "folder") {
    const Chevron = row.expanded ? ChevronDown : ChevronRight;
    const Icon = row.expanded ? FolderOpen : Folder;
    return (
      <button
        type="button"
        role="treeitem"
        className="row file-tree-row file-folder"
        style={style}
        title={row.path}
        aria-expanded={row.expanded}
        aria-level={row.depth + 1}
        tabIndex={focused ? 0 : -1}
        data-tree-key={row.key}
        data-ignored={row.ignored || undefined}
        onFocus={() => onFocusRow(row.key)}
        onClick={() => {
          onFocusRow(row.key);
          onToggleFolder(row.workspace, row.path);
        }}
      >
        <Chevron aria-hidden="true" />
        <Icon aria-hidden="true" />
        <span className="truncate">{row.name}</span>
        {row.loading && (
          <RefreshCw className="file-tree-spin motion-safe:animate-spin" aria-hidden="true" />
        )}
        {row.hasChanges && <span className="git-folder-dot" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <button
      type="button"
      role="treeitem"
      className="row file-tree-row file-row"
      style={style}
      title={row.path}
      aria-level={row.depth + 1}
      aria-current={active || undefined}
      tabIndex={focused ? 0 : -1}
      data-tree-key={row.key}
      data-ignored={row.ignored || undefined}
      data-git={row.gitStatus}
      onFocus={() => onFocusRow(row.key)}
      onClick={() => {
        onFocusRow(row.key);
        onOpenFile(row.file);
      }}
    >
      <FileIcon mimeType={row.file.mimeType} name={row.name} />
      <span className="min-w-0 grow truncate">{row.name}</span>
      {row.gitStatus && (
        <span className="git-badge" data-git={row.gitStatus}>
          {row.gitStatus}
        </span>
      )}
    </button>
  );
});

function readStoredExpanded(storageKey: string, workspaceCount: number): ReadonlySet<string> {
  const initial = new Set<string>();
  for (let ws = 0; ws < workspaceCount; ws++) {
    initial.add(treeDirKey(ws, ""));
  }
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return initial;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return initial;
    const restored = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const sep = item.indexOf("\0");
      if (sep <= 0) continue;
      const ws = Number(item.slice(0, sep));
      if (Number.isInteger(ws) && ws >= 0 && ws < workspaceCount) {
        restored.add(item);
      }
    }
    return restored.size > 0 ? restored : initial;
  } catch {
    return initial;
  }
}

export const FileExplorer = memo(function FileExplorer({
  project,
  hidden,
  active,
  activeFile,
  gitByWorkspace,
  onRefreshGit,
  open,
}: {
  project: ProjectSummary;
  hidden: boolean;
  active: boolean;
  activeFile?: { readonly workspace: number; readonly path: string };
  gitByWorkspace: ReadonlyMap<number, WorkspaceGitInfo>;
  onRefreshGit: () => void;
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const storageKey = `eevee:file-tree-open:${project.id}`;
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() =>
    readStoredExpanded(storageKey, project.workspaces.length),
  );
  const [changedCollapsed, setChangedCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [dirCache, setDirCache] = useState<ReadonlyMap<string, DirectorySnapshot>>(() => new Map());

  const dirCacheRef = useRef(dirCache);
  dirCacheRef.current = dirCache;
  const expandedRef = useRef(expandedDirs);
  expandedRef.current = expandedDirs;
  const inflightRef = useRef(new Map<string, Promise<void>>());
  const generationRef = useRef(0);
  const loadedOnceRef = useRef(false);
  const prevWorkspacesRef = useRef(project.workspaces);

  const scrollRef = useRef<HTMLDivElement>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef<number | undefined>(undefined);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [focusedKey, setFocusedKey] = useState<string>();
  const pendingFocusKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        sessionStorage.setItem(storageKey, JSON.stringify([...expandedDirs]));
      } catch {}
    }, 250);
    return () => clearTimeout(timer);
  }, [storageKey, expandedDirs]);

  const fetchDirectory = useCallback(
    async (
      workspace: number,
      dir: string,
      opts?: { force?: boolean; autoCompactDepth?: number },
    ) => {
      const key = treeDirKey(workspace, dir);
      const current = dirCacheRef.current.get(key);
      if (!opts?.force && (current?.status === "loaded" || current?.status === "loading")) {
        return;
      }
      if (!opts?.force) {
        const running = inflightRef.current.get(key);
        if (running) return running;
      }

      const gen = generationRef.current;
      if (!current || current.status === "error") {
        setDirCache((prev) => {
          const next = new Map(prev);
          next.set(key, { status: "loading", entries: [], truncated: false, total: 0 });
          return next;
        });
      }

      const task: Promise<void> = (async () => {
        try {
          const res = await api.listProjectFileTree(project.id, {
            workspace,
            dir: dir || undefined,
          });
          if (generationRef.current !== gen) return;
          setDirCache((prev) => {
            const next = new Map(prev);
            next.set(key, {
              status: "loaded",
              entries: res.entries,
              truncated: res.truncated,
              total: res.total,
            });
            return next;
          });

          const depthLeft = opts?.autoCompactDepth ?? MAX_AUTO_COMPACT_DEPTH;
          if (
            dir !== "" &&
            depthLeft > 0 &&
            !res.truncated &&
            res.entries.length === 1 &&
            res.entries[0]?.kind === "folder" &&
            expandedRef.current.has(key)
          ) {
            const onlyChild = res.entries[0];
            const childKey = treeDirKey(workspace, onlyChild.path);
            setExpandedDirs((prev) => {
              if (prev.has(childKey)) return prev;
              const next = new Set(prev);
              next.add(childKey);
              return next;
            });
            await fetchDirectory(workspace, onlyChild.path, {
              force: opts?.force,
              autoCompactDepth: depthLeft - 1,
            });
          }
        } catch (cause) {
          if (generationRef.current !== gen) return;
          setDirCache((prev) => {
            const next = new Map(prev);
            next.set(key, {
              status: "error",
              entries: [],
              truncated: false,
              total: 0,
              error: errorMessage(cause),
            });
            return next;
          });
        }
      })().finally(() => {
        if (inflightRef.current.get(key) === task) {
          inflightRef.current.delete(key);
        }
      });
      inflightRef.current.set(key, task);
      return task;
    },
    [project.id],
  );

  // Reset cache when project workspaces change (e.g. edited in Project Settings).
  useEffect(() => {
    if (prevWorkspacesRef.current === project.workspaces) return;
    prevWorkspacesRef.current = project.workspaces;
    generationRef.current += 1;
    inflightRef.current.clear();
    loadedOnceRef.current = false;
    setDirCache(new Map());
    setExpandedDirs(readStoredExpanded(storageKey, project.workspaces.length));
  }, [project.workspaces, storageKey]);

  // Lazily load all currently expanded directories when Explorer becomes active.
  useEffect(() => {
    if (!active) return;
    loadedOnceRef.current = true;
    const targets: { workspace: number; dir: string }[] = [];
    for (const key of expandedRef.current) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const workspace = Number(key.slice(0, sep));
      const dir = key.slice(sep + 1);
      if (workspace < 0 || workspace >= project.workspaces.length) continue;
      if (!dirCacheRef.current.has(key)) {
        targets.push({ workspace, dir });
      }
    }
    if (targets.length > 0) {
      void Promise.all(targets.map(({ workspace, dir }) => fetchDirectory(workspace, dir)));
    }
  }, [active, project.workspaces.length, fetchDirectory]);

  // Track viewport size for virtualization.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || hidden) return;
    const measure = () => {
      if (node.clientHeight > 0) setViewportHeight(node.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hidden]);

  useEffect(
    () => () => {
      if (scrollRaf.current !== undefined) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  const selectedIndex = project.workspaces.indexOf(workspacePath);
  const selectedWorkspace = project.workspaces[selectedIndex];
  const needle = query.trim();
  const searching = needle.length > 0;

  const changedCount = useMemo(() => {
    let total = 0;
    for (const [workspace, info] of gitByWorkspace) {
      if (!info.isGitRepo) continue;
      if (selectedIndex >= 0 && workspace !== selectedIndex) continue;
      total += info.entries.length;
    }
    return total;
  }, [gitByWorkspace, selectedIndex]);

  const filterChanged = changedOnly && changedCount > 0;

  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(needle), 150);
    return () => clearTimeout(timer);
  }, [needle]);

  const loadSearch = useCallback(
    async (signal: AbortSignal) => {
      if (!settledQuery) return undefined;
      const { files } = await api.listProjectFiles(project.id, {
        q: settledQuery,
        ...(selectedIndex < 0 ? {} : { workspace: selectedIndex }),
        limit: FILE_LIMIT,
        signal,
      });
      return { query: settledQuery, workspace: selectedIndex, files };
    },
    [project.id, selectedIndex, settledQuery],
  );
  const search = useQuery(loadSearch, project.updatedAt, active && Boolean(settledQuery));

  const resultFiles = useMemo(() => {
    const raw =
      search.data?.query === needle && search.data.workspace === selectedIndex
        ? search.data.files
        : undefined;
    if (!raw || !filterChanged) return raw;
    return raw.filter((file) => {
      const wsGit = gitByWorkspace.get(file.workspace);
      return Boolean(wsGit?.isGitRepo && wsGit.statusByPath.has(file.path));
    });
  }, [search.data, needle, selectedIndex, filterChanged, gitByWorkspace]);

  const changedTrees = useMemo(() => {
    if (!filterChanged) return undefined;
    const prefixed = project.workspaces.length > 1;
    const map = new Map<number, ReturnType<typeof buildGitChangedTree>>();
    for (let ws = 0; ws < project.workspaces.length; ws++) {
      if (selectedIndex >= 0 && ws !== selectedIndex) continue;
      const directory = project.workspaces[ws];
      const info = gitByWorkspace.get(ws);
      if (!directory || !info?.isGitRepo || info.entries.length === 0) continue;
      map.set(ws, buildGitChangedTree(ws, directoryName(directory), info.entries, prefixed));
    }
    return map;
  }, [filterChanged, project.workspaces, selectedIndex, gitByWorkspace]);

  const rows = useMemo<FlatTreeRow[]>(() => {
    if (searching) return [];
    const list: FlatTreeRow[] = [];
    for (let ws = 0; ws < project.workspaces.length; ws++) {
      if (selectedIndex >= 0 && ws !== selectedIndex) continue;
      const directory = project.workspaces[ws];
      if (!directory) continue;
      const rootName = directoryName(directory);
      const git = gitByWorkspace.get(ws);
      if (filterChanged) {
        const nodes = changedTrees?.get(ws);
        if (nodes && git) {
          list.push(
            ...flattenChangedWorkspaceTree({
              workspace: ws,
              directory,
              rootName,
              nodes,
              collapsedDirs: changedCollapsed,
              git,
            }),
          );
        }
      } else {
        list.push(
          ...flattenLazyWorkspaceTree({
            workspace: ws,
            directory,
            rootName,
            dirCache,
            expandedDirs,
            git,
          }),
        );
      }
    }
    return list;
  }, [
    searching,
    project.workspaces,
    selectedIndex,
    gitByWorkspace,
    filterChanged,
    changedTrees,
    changedCollapsed,
    dirCache,
    expandedDirs,
  ]);

  const activeFileKey = activeFile ? `file:${activeFile.workspace}\0${activeFile.path}` : undefined;
  const hasExpandedSubfolders = useMemo(() => {
    if (filterChanged) return false;
    for (const key of expandedDirs) {
      const sep = key.indexOf("\0");
      if (sep >= 0 && key.slice(sep + 1) !== "") return true;
    }
    return false;
  }, [expandedDirs, filterChanged]);

  const toggleRoot = useCallback(
    (workspace: number) => {
      const key = treeDirKey(workspace, "");
      if (filterChanged) {
        setChangedCollapsed((prev) => {
          const next = new Set(prev);
          if (!next.delete(key)) next.add(key);
          return next;
        });
        return;
      }
      const willExpand = !expandedRef.current.has(key);
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (willExpand) next.add(key);
        else next.delete(key);
        return next;
      });
      if (willExpand) void fetchDirectory(workspace, "");
    },
    [filterChanged, fetchDirectory],
  );

  const toggleFolder = useCallback(
    (workspace: number, path: string) => {
      const key = treeDirKey(workspace, path);
      if (filterChanged) {
        setChangedCollapsed((prev) => {
          const next = new Set(prev);
          if (!next.delete(key)) next.add(key);
          return next;
        });
        return;
      }
      const willExpand = !expandedRef.current.has(key);
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (willExpand) next.add(key);
        else next.delete(key);
        return next;
      });
      if (willExpand) void fetchDirectory(workspace, path);
    },
    [filterChanged, fetchDirectory],
  );

  const handleRefresh = useCallback(() => {
    generationRef.current += 1;
    inflightRef.current.clear();
    onRefreshGit();
    const expanded = expandedRef.current;
    const targets: { workspace: number; dir: string }[] = [];
    for (const key of expanded) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const workspace = Number(key.slice(0, sep));
      const dir = key.slice(sep + 1);
      if (workspace >= 0 && workspace < project.workspaces.length) {
        targets.push({ workspace, dir });
      }
    }
    setDirCache((prev) => {
      const kept = new Map<string, DirectorySnapshot>();
      for (const [key, snap] of prev) {
        if (expanded.has(key)) kept.set(key, snap);
      }
      return kept;
    });
    setRefreshing(true);
    void Promise.all(
      targets.map(({ workspace, dir }) => fetchDirectory(workspace, dir, { force: true })),
    ).finally(() => setRefreshing(false));
  }, [onRefreshGit, project.workspaces.length, fetchDirectory]);

  const handleCollapseAll = useCallback(() => {
    if (filterChanged) {
      const next = new Set<string>();
      for (const row of rows) {
        if (row.kind === "folder") next.add(row.key);
      }
      setChangedCollapsed(next);
      return;
    }
    const roots = new Set<string>();
    for (let ws = 0; ws < project.workspaces.length; ws++) {
      roots.add(treeDirKey(ws, ""));
    }
    setExpandedDirs(roots);
  }, [filterChanged, rows, project.workspaces.length]);

  const scrollRowIntoView = useCallback((index: number) => {
    const container = scrollRef.current;
    if (!container || index < 0) return;
    const rowTop = index * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    if (rowTop < viewTop) {
      container.scrollTop = Math.max(0, rowTop - 8);
    } else if (rowBottom > viewBottom) {
      container.scrollTop = rowBottom - container.clientHeight + 8;
    }
  }, []);

  const handleRevealActive = useCallback(() => {
    if (!activeFile) return;
    if (searching) setQuery("");
    if (selectedIndex >= 0 && selectedIndex !== activeFile.workspace) {
      setWorkspacePath("");
    }
    const wsGit = gitByWorkspace.get(activeFile.workspace);
    if (filterChanged && !wsGit?.statusByPath.has(activeFile.path)) {
      setChangedOnly(false);
    }
    const dirs = ["", ...ancestorDirs(activeFile.path)];
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      for (const dir of dirs) next.add(treeDirKey(activeFile.workspace, dir));
      return next;
    });
    const targetKey = `file:${activeFile.workspace}\0${activeFile.path}`;
    pendingFocusKey.current = targetKey;
    setFocusedKey(targetKey);
    void Promise.all(
      dirs.map((dir) => fetchDirectory(activeFile.workspace, dir, { autoCompactDepth: 0 })),
    );
  }, [activeFile, searching, selectedIndex, gitByWorkspace, filterChanged, fetchDirectory]);

  // Fulfill pending focus/scroll request once target row appears in flattened list.
  useEffect(() => {
    const target = pendingFocusKey.current;
    if (!target) return;
    const idx = rows.findIndex((row) => row.key === target);
    if (idx < 0) return;
    pendingFocusKey.current = undefined;
    scrollRowIntoView(idx);
    requestAnimationFrame(() => {
      scrollRef.current
        ?.querySelector<HTMLButtonElement>(`[data-tree-key="${CSS.escape(target)}"]`)
        ?.focus({ preventScroll: true });
    });
  }, [rows, scrollRowIntoView]);

  const focusableIndices = useMemo(() => {
    const map = new Map<string, number>();
    const list: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.kind === "notice") continue;
      map.set(row.key, i);
      list.push(i);
    }
    return { map, list };
  }, [rows]);

  const effectiveFocusedKey =
    focusedKey && focusableIndices.map.has(focusedKey)
      ? focusedKey
      : activeFileKey && focusableIndices.map.has(activeFileKey)
        ? activeFileKey
        : rows[focusableIndices.list[0] ?? -1]?.key;

  const focusRowAt = useCallback(
    (rowIndex: number) => {
      const row = rows[rowIndex];
      if (!row || row.kind === "notice") return;
      setFocusedKey(row.key);
      scrollRowIntoView(rowIndex);
      requestAnimationFrame(() => {
        scrollRef.current
          ?.querySelector<HTMLButtonElement>(`[data-tree-key="${CSS.escape(row.key)}"]`)
          ?.focus({ preventScroll: true });
      });
    },
    [rows, scrollRowIntoView],
  );

  const handleTreeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!focusableIndices.list.length) return;
      const currentKey = effectiveFocusedKey;
      const currentRowIdx = currentKey ? (focusableIndices.map.get(currentKey) ?? -1) : -1;
      const pos = currentRowIdx >= 0 ? focusableIndices.list.indexOf(currentRowIdx) : -1;
      const currentRow = currentRowIdx >= 0 ? rows[currentRowIdx] : undefined;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextIdx =
          focusableIndices.list[Math.min(focusableIndices.list.length - 1, pos + 1)] ??
          focusableIndices.list[0];
        if (nextIdx !== undefined) focusRowAt(nextIdx);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prevIdx = focusableIndices.list[Math.max(0, pos - 1)] ?? focusableIndices.list[0];
        if (prevIdx !== undefined) focusRowAt(prevIdx);
      } else if (event.key === "Home") {
        event.preventDefault();
        const firstIdx = focusableIndices.list[0];
        if (firstIdx !== undefined) focusRowAt(firstIdx);
      } else if (event.key === "End") {
        event.preventDefault();
        const lastIdx = focusableIndices.list.at(-1);
        if (lastIdx !== undefined) focusRowAt(lastIdx);
      } else if (event.key === "ArrowRight" && currentRow) {
        if (currentRow.kind === "root") {
          event.preventDefault();
          if (!currentRow.expanded) toggleRoot(currentRow.workspace);
          else {
            const nextIdx = focusableIndices.list[pos + 1];
            if (nextIdx !== undefined && (rows[nextIdx]?.depth ?? 0) > currentRow.depth) {
              focusRowAt(nextIdx);
            }
          }
        } else if (currentRow.kind === "folder") {
          event.preventDefault();
          if (!currentRow.expanded) toggleFolder(currentRow.workspace, currentRow.path);
          else {
            const nextIdx = focusableIndices.list[pos + 1];
            if (nextIdx !== undefined && (rows[nextIdx]?.depth ?? 0) > currentRow.depth) {
              focusRowAt(nextIdx);
            }
          }
        }
      } else if (event.key === "ArrowLeft" && currentRow) {
        if (currentRow.kind === "root") {
          if (currentRow.expanded) {
            event.preventDefault();
            toggleRoot(currentRow.workspace);
          }
        } else if (currentRow.kind === "folder" && currentRow.expanded) {
          event.preventDefault();
          toggleFolder(currentRow.workspace, currentRow.path);
        } else if (currentRow.kind === "folder" || currentRow.kind === "file") {
          const parentIdx = focusableIndices.map.get(currentRow.parentKey);
          if (parentIdx !== undefined) {
            event.preventDefault();
            focusRowAt(parentIdx);
          }
        }
      }
    },
    [focusableIndices, effectiveFocusedKey, rows, focusRowAt, toggleRoot, toggleFolder],
  );

  const virtualize = rows.length > VIRTUALIZE_THRESHOLD;
  useEffect(() => {
    if (virtualize && scrollRef.current) {
      setScrollTop(scrollRef.current.scrollTop);
    }
  }, [virtualize]);
  const startIndex = virtualize ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const endIndex = virtualize
    ? Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN)
    : rows.length;
  const visibleRows = virtualize ? rows.slice(startIndex, endIndex) : rows;
  const topSpacer = virtualize ? startIndex * ROW_HEIGHT : 0;
  const bottomSpacer = virtualize ? (rows.length - endIndex) * ROW_HEIGHT : 0;

  return (
    <section className="pane" hidden={hidden} aria-label={t("Workspace files")}>
      {project.workspaces.length > 1 && (
        <div className="workspace-switcher">
          <div className="flex items-center gap-2">
            <Folder className="size-4 shrink-0 text-muted" aria-hidden="true" />
            <Select
              variant="compact"
              className="min-w-0 flex-1"
              ariaLabel={t("Switch workspace")}
              value={selectedWorkspace ?? ""}
              options={[
                { value: "", label: t("All workspaces") },
                ...project.workspaces.map((directory) => ({
                  value: directory,
                  label: directoryName(directory),
                  title: directory,
                })),
              ]}
              onChange={setWorkspacePath}
            />
          </div>
          {selectedWorkspace && (
            <div className="workspace-path truncate" title={selectedWorkspace}>
              {selectedWorkspace}
            </div>
          )}
        </div>
      )}
      <div className="panel-tools file-explorer-tools">
        <div className="search grow">
          <Search aria-hidden="true" />
          <input
            type="search"
            name="workspaceFileSearch"
            aria-label={t("Search workspace files")}
            placeholder={t("Search files…")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              } else if (event.key === "ArrowDown" && searching) {
                event.preventDefault();
                searchResultsRef.current
                  ?.querySelector<HTMLButtonElement>("button.file-row")
                  ?.focus();
              } else if (event.key === "Enter" && searching && resultFiles?.length === 1) {
                const only = resultFiles[0];
                if (only) {
                  event.preventDefault();
                  open(only);
                }
              }
            }}
          />
        </div>
        {changedCount > 0 && (
          <button
            type="button"
            className="git-changed-chip"
            aria-label={t("Show only changed files")}
            aria-pressed={filterChanged}
            onClick={() => setChangedOnly((current) => !current)}
          >
            {t("Changed ({count})", { count: changedCount })}
          </button>
        )}
        {activeFile && !searching && (
          <button
            type="button"
            className="icon"
            aria-label={t("Reveal active file")}
            title={t("Reveal active file")}
            onClick={handleRevealActive}
          >
            <LocateFixed />
          </button>
        )}
        {!searching && (
          <button
            type="button"
            className="icon"
            aria-label={t("Collapse folders")}
            title={t("Collapse folders")}
            disabled={!filterChanged && !hasExpandedSubfolders}
            onClick={handleCollapseAll}
          >
            <ChevronsDownUp />
          </button>
        )}
        <button
          type="button"
          className="icon"
          aria-label={t("Refresh files")}
          title={t("Refresh files")}
          aria-busy={refreshing}
          onClick={handleRefresh}
        >
          <RefreshCw className={refreshing ? "motion-safe:animate-spin" : undefined} />
        </button>
      </div>
      <div
        ref={scrollRef}
        className="scroll file-list"
        onScroll={(event) => {
          if (!virtualize) return;
          const target = event.currentTarget;
          if (scrollRaf.current !== undefined) return;
          scrollRaf.current = requestAnimationFrame(() => {
            scrollRaf.current = undefined;
            setScrollTop(target.scrollTop);
          });
        }}
      >
        {searching ? (
          <div ref={searchResultsRef}>
            <ErrorLine message={needle === settledQuery ? search.error : undefined} />
            {!resultFiles && !(needle === settledQuery && search.error) && (
              <Empty>{t("Loading…")}</Empty>
            )}
            {resultFiles?.length === 0 && <Empty>{t("No files found.")}</Empty>}
            {project.workspaces.map((directory, index) => {
              const matches = resultFiles?.filter(({ workspace }) => workspace === index);
              if (!matches?.length) return null;
              const wsGit = gitByWorkspace.get(index);
              return (
                <section key={directory} className="file-group">
                  {project.workspaces.length > 1 && selectedIndex < 0 && (
                    <h2 title={directory}>
                      <Folder aria-hidden="true" />{" "}
                      <span className="truncate">{directoryName(directory)}</span>
                    </h2>
                  )}
                  {matches.map((file) => {
                    const { name, directory: relDir } = splitFilePath(file.path);
                    return (
                      <SearchFileRow
                        key={file.path}
                        file={file}
                        name={name}
                        directory={relDir}
                        gitStatus={wsGit?.isGitRepo ? wsGit.statusByPath.get(file.path) : undefined}
                        active={
                          activeFile?.workspace === file.workspace && activeFile.path === file.path
                        }
                        open={open}
                      />
                    );
                  })}
                </section>
              );
            })}
            {resultFiles?.length === FILE_LIMIT && <Empty>{t("Showing 100 matches.")}</Empty>}
          </div>
        ) : rows.length === 0 ? (
          <Empty>{loadedOnceRef.current ? t("No files found.") : t("Loading…")}</Empty>
        ) : (
          <div
            role="tree"
            className="file-tree"
            aria-label={t("Workspace files")}
            onKeyDown={handleTreeKeyDown}
          >
            {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden="true" />}
            {visibleRows.map((row) => (
              <TreeRowItem
                key={row.key}
                row={row}
                active={row.kind === "file" && row.key === activeFileKey}
                focused={row.key === effectiveFocusedKey}
                onToggleRoot={toggleRoot}
                onToggleFolder={toggleFolder}
                onOpenFile={open}
                onFocusRow={setFocusedKey}
              />
            ))}
            {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden="true" />}
          </div>
        )}
      </div>
    </section>
  );
});
