import type { ProjectSummary, WorkspaceFile } from "@eevee/protocol";
import {
  ChevronsDownUp,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  LocateFixed,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  type MouseEvent,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useContextMenu } from "./action-menu.tsx";
import { api, invalidateWorkspaceFiles, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { fileActions } from "./file-actions.tsx";
import { FileIcon } from "./file-icon.tsx";
import { buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import type { PierreFileTreeHandle } from "./pierre-file-tree.tsx";
import { Select } from "./select.tsx";
import { shortcutKeys } from "./shortcuts.ts";
import { Empty, ErrorLine, Loading } from "./ui.tsx";
import { useSettled } from "./workspace-git.ts";

const PierreFileTree = lazyPart(() => import("./pierre-file-tree.tsx"));

export const FILE_SEARCH_ID = "workspaceFileSearch";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

export type ExplorerTarget = { readonly workspace: number; readonly path: string };

export const FileExplorer = memo(function FileExplorer({
  project,
  active,
  activeFile,
  folder,
  gitByWorkspace,
  onRefreshGit,
  pulse,
  openChange,
  open,
}: {
  project: ProjectSummary;
  active: boolean;
  activeFile?: ExplorerTarget;
  folder?: ExplorerTarget;
  gitByWorkspace: ReadonlyMap<number, WorkspaceGitInfo>;
  onRefreshGit: () => void;
  pulse: number;
  openChange: (file: WorkspaceFile) => void;
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  useEscapeLayer(active && searchFocused && Boolean(query), () => setQuery(""));
  const [workspacePath, setWorkspacePath] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [reveal, setReveal] = useState<ExplorerTarget>();
  const [settledNeedle, setSettledNeedle] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [hasExpandedSubfolders, setHasExpandedSubfolders] = useState(false);

  const forceRefreshRef = useRef(false);
  const latestPulse = useRef(pulse);
  latestPulse.current = pulse;
  const loadedPulse = useRef(pulse);
  const treeRef = useRef<PierreFileTreeHandle>(null);
  const listId = useId();
  const [row, setRow] = useState(0);

  const selectedIndex = project.workspaces.indexOf(workspacePath);
  const selectedWorkspace = project.workspaces[selectedIndex];
  const workspacesSignature = useMemo(() => project.workspaces.join("\0"), [project.workspaces]);
  const cacheKey = `file-tree:${project.id}:${workspacesSignature}`;
  const expansionKey =
    selectedWorkspace === undefined ? project.id : JSON.stringify([project.id, selectedWorkspace]);

  const loadTree = useCallback(
    async (signal: AbortSignal) => {
      const refresh = forceRefreshRef.current || loadedPulse.current !== latestPulse.current;
      forceRefreshRef.current = false;
      loadedPulse.current = latestPulse.current;
      try {
        return await api.listProjectFileTree(project.id, {
          ...(refresh ? { refresh: true } : {}),
          signal,
        });
      } finally {
        if (refresh) setRefreshing(false);
      }
    },
    [project.id],
  );

  const treeQuery = useQuery(loadTree, project.updatedAt + pulse, active, {
    cacheKey,
    staleTimeMs: 10_000,
  });
  const tree = useSettled(treeQuery.data);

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

  const treeData = useMemo(
    () =>
      buildPierreTreeData({
        snapshots: tree?.workspaces ?? [],
        workspaceCount: project.workspaces.length,
        selectedWorkspace: selectedIndex,
        gitByWorkspace,
        changedOnly: filterChanged,
      }),
    [tree?.workspaces, project.workspaces.length, selectedIndex, gitByWorkspace, filterChanged],
  );

  const activeTreePath = useMemo(
    () => (activeFile ? treeData.toTreePath(activeFile.workspace, activeFile.path) : undefined),
    [activeFile, treeData],
  );

  const search = query.trim().replaceAll("\\", "/");
  const needle = search.toLowerCase();
  const matchingFilePaths = useMemo(() => {
    if (!needle) return undefined;
    const matches: string[] = [];
    for (const path of treeData.paths) {
      if (path.toLowerCase().includes(needle)) {
        matches.push(path);
      }
    }
    return matches;
  }, [needle, treeData.paths]);

  const noSearchMatches = Boolean(needle) && matchingFilePaths?.length === 0;
  const searchOnServer =
    active &&
    Boolean(search) &&
    !filterChanged &&
    (treeData.truncated ||
      (treeQuery.data?.workspaces.length ?? 0) <
        (selectedIndex < 0 ? project.workspaces.length : 1) ||
      noSearchMatches);

  useEffect(() => {
    if (!searchOnServer) return;
    const timer = setTimeout(() => setSettledNeedle(search), 100);
    return () => clearTimeout(timer);
  }, [search, searchOnServer]);

  const loadSearch = useCallback(
    async (signal: AbortSignal) =>
      (
        await api.listProjectFiles(project.id, {
          q: settledNeedle,
          workspace: selectedIndex < 0 ? undefined : selectedIndex,
          limit: 100,
          signal,
        })
      ).files,
    [project.id, selectedIndex, settledNeedle],
  );
  const searching = searchOnServer && search === settledNeedle;
  const searchResult = useQuery(loadSearch, 0, searching, {
    cacheKey: `file-search:${project.id}:${selectedIndex}:${settledNeedle}`,
    staleTimeMs: 10_000,
  });
  const rankedFiles = useMemo(() => {
    if (!searching || !searchResult.data?.length) return undefined;
    const ranked = searchResult.data;
    const keys = new Set(ranked.map((file) => treeData.toTreePath(file.workspace, file.path)));
    const localChanges = treeData.gitStatus.flatMap(({ path }) => {
      if (keys.has(path) || !path.toLowerCase().includes(needle)) return [];
      const file = treeData.resolveFile(path);
      return file ? [file] : [];
    });
    return [...ranked, ...localChanges];
  }, [searching, searchResult.data, treeData, needle]);
  const selectedRow = rankedFiles ? Math.min(row, rankedFiles.length - 1) : -1;
  const moveRow = (step: number, count: number) => {
    const next = (selectedRow + step + count) % count;
    setRow(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
  };
  const hiddenDirectories = useMemo(
    () =>
      (tree?.workspaces ?? [])
        .filter(({ workspace }) => selectedIndex < 0 || workspace === selectedIndex)
        .flatMap(({ hidden }) => hidden),
    [tree?.workspaces, selectedIndex],
  );
  const pendingSearch =
    searchOnServer && (!searching || (!searchResult.data && !searchResult.error));
  const revealPath = reveal ? treeData.toTreePath(reveal.workspace, reveal.path) : undefined;
  const treePaths = useMemo(
    () =>
      revealPath && !treeData.paths.some((path) => path.startsWith(revealPath))
        ? [...treeData.paths, revealPath]
        : treeData.paths,
    [revealPath, treeData.paths],
  );

  useEffect(() => {
    if (selectedIndex < 0 && workspacePath !== "") {
      setWorkspacePath("");
    }
  }, [selectedIndex, workspacePath]);

  const handleOpenTreePath = useCallback(
    (treePath: string) => {
      const file = treeData.resolveFile(treePath);
      if (file) (filterChanged ? openChange : open)(file);
    },
    [treeData, open, openChange, filterChanged],
  );

  const { show: showMenu, menu } = useContextMenu();
  const showPathMenu = (event: MouseEvent, treePath: string) => {
    const folder = treePath.endsWith("/");
    const file = treeData.resolveFile(folder ? treePath.slice(0, -1) : treePath);
    const directory = file && project.workspaces[file.workspace];
    if (!file || directory === undefined) return;
    const status = treeData.gitStatus.find(({ path }) => path === treePath)?.status;
    const deleted = status === "deleted";
    showMenu(event, file.name, [
      [
        ...(folder || deleted
          ? []
          : [{ label: "Open" as const, icon: <FileText />, run: () => open(file) }]),
        ...(status && status !== "ignored"
          ? [{ label: "View Git diff" as const, icon: <FileDiff />, run: () => openChange(file) }]
          : []),
      ],
      fileActions({ projectId: project.id, directory, file, folder, deleted }),
    ]);
  };

  const handleRefresh = useCallback(() => {
    forceRefreshRef.current = true;
    setRefreshing(true);
    invalidateWorkspaceFiles(project.id);
    onRefreshGit();
  }, [project.id, onRefreshGit]);

  const show = (target: ExplorerTarget) => {
    setQuery("");
    setChangedOnly(false);
    if (selectedIndex !== target.workspace) setWorkspacePath("");
    setReveal(target);
  };
  const showFolder = useEffectEvent(({ workspace, path }: ExplorerTarget) =>
    show({ workspace, path: `${path}/` }),
  );
  useEffect(() => {
    if (folder) showFolder(folder);
  }, [folder]);

  const handleCollapseAll = useCallback(() => {
    treeRef.current?.collapseAll();
  }, []);

  return (
    <section className="pane file-explorer" aria-label={t("Workspace files")}>
      <header className="file-explorer-header">
        <h2>{t("Files")}</h2>
        {changedCount > 0 && (
          <button
            type="button"
            className="git-changed-chip"
            aria-label={t("Show only changed files")}
            aria-pressed={filterChanged}
            onClick={() => setChangedOnly((current) => !current)}
          >
            {t("Changes")}
            <span className="git-changed-count">{changedCount}</span>
          </button>
        )}
        {activeFile && (
          <button
            type="button"
            className="icon"
            aria-label={t("Reveal active file")}
            title={t("Reveal active file")}
            onClick={() => show({ ...activeFile })}
          >
            <LocateFixed />
          </button>
        )}
        {!needle && (
          <button
            type="button"
            className="icon"
            aria-label={t("Collapse folders")}
            title={t("Collapse folders")}
            disabled={!hasExpandedSubfolders}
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
      </header>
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
      <div className="file-explorer-search">
        <div className="inspector-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            id={FILE_SEARCH_ID}
            name="workspaceFileSearch"
            aria-label={t("Search workspace files")}
            aria-controls={rankedFiles ? listId : undefined}
            aria-activedescendant={rankedFiles ? `${listId}-${selectedRow}` : undefined}
            placeholder={t("Search files…")}
            value={query}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(event) => {
              setReveal(undefined);
              setRow(0);
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              const chosen = rankedFiles?.[selectedRow];
              if (event.key === "Enter" && chosen) {
                event.preventDefault();
                open(chosen);
              } else if (rankedFiles && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                moveRow(event.key === "ArrowDown" ? 1 : -1, rankedFiles.length);
              } else if (event.key === "ArrowDown" && !noSearchMatches) {
                event.preventDefault();
                treeRef.current?.focusTree();
              } else if (event.key === "Enter" && !rankedFiles && matchingFilePaths) {
                const paths = matchingFilePaths.filter((path) => !path.endsWith("/"));
                const best = paths.find((path) => baseName(path).toLowerCase().includes(needle));
                const first = best ?? paths[0];
                if (first) {
                  event.preventDefault();
                  handleOpenTreePath(first);
                }
              }
            }}
          />
        </div>
      </div>
      {treePaths.length > 0 && <ErrorLine message={treeQuery.error} />}
      {searching && <ErrorLine message={searchResult.error} />}
      <div className="file-tree-viewport">
        {rankedFiles ? (
          <div
            id={listId}
            role="listbox"
            className="scroll file-search-results"
            aria-label={t("Search workspace files")}
          >
            {rankedFiles.map((file, index) => (
              <button
                key={JSON.stringify([file.workspace, file.path])}
                type="button"
                role="option"
                id={`${listId}-${index}`}
                aria-selected={index === selectedRow}
                title={file.label}
                onClick={() => open(file)}
                onContextMenu={(event) => {
                  const path = treeData.toTreePath(file.workspace, file.path);
                  if (path) showPathMenu(event, path);
                }}
              >
                <FileIcon path={file.name} />
                <span className="truncate">{file.name}</span>
                <span className="truncate">{file.dir}</span>
              </button>
            ))}
          </div>
        ) : (!treeQuery.data && !treeQuery.error) || (pendingSearch && noSearchMatches) ? (
          <Loading />
        ) : !treePaths.length && !needle && !filterChanged ? (
          <div className="inspector-empty scroll">
            <FolderOpen aria-hidden="true" />
            <h2>{t(treeQuery.error ? "Couldn’t load the file list" : "No files to show")}</h2>
            <p>
              {t(
                treeQuery.error
                  ? "Make sure Eevee is still running, then try again."
                  : "Add files to your workspace, then refresh to see them here.",
              )}
            </p>
            <button type="button" className="button" onClick={handleRefresh}>
              {t(treeQuery.error ? "Retry" : "Refresh files")}
            </button>
          </div>
        ) : treePaths.length === 0 ? (
          <Empty>{t("No files found.")}</Empty>
        ) : (
          <>
            {noSearchMatches && <Empty>{t("No files found.")}</Empty>}
            <div className="file-tree-host" hidden={noSearchMatches}>
              <Suspense fallback={<Loading />}>
                <PierreFileTree
                  ref={treeRef}
                  key={expansionKey}
                  expansionKey={expansionKey}
                  paths={treePaths}
                  gitStatus={treeData.gitStatus}
                  rootDirs={treeData.rootDirs}
                  activePath={folder ? revealPath : activeTreePath}
                  reveal={revealPath ? reveal : undefined}
                  revealPath={revealPath}
                  searchQuery={search}
                  changedOnly={filterChanged}
                  onOpenPath={handleOpenTreePath}
                  onPathMenu={showPathMenu}
                  onExpandedCountChange={setHasExpandedSubfolders}
                />
              </Suspense>
            </div>
            {treeData.truncated && !filterChanged && (
              <div className="file-tree-footer">
                {t("File list is incomplete. Search to find more files.")}
              </div>
            )}
            {hiddenDirectories.length > 0 && !filterChanged && !needle && (
              <details className="file-tree-footer">
                <summary>
                  {t("{count} directories not listed", { count: hiddenDirectories.length })}
                </summary>
                <p>
                  {t(
                    "Build output, dependencies and ignored directories are left out. To open a file in one, type its full path after {shortcut}.",
                    { shortcut: shortcutKeys("quickOpen") },
                  )}
                </p>
                <ul className="scroll">
                  {hiddenDirectories.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
      {menu}
    </section>
  );
});
