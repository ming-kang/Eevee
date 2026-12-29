import {
  type ProjectSummary,
  type WorkspaceFile,
  type WorkspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import {
  ChevronRight,
  ChevronsDownUp,
  FileDiff,
  FileText,
  FolderPlus,
  LocateFixed,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  type MouseEvent,
  memo,
  type Ref,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActionMenu, useContextMenu } from "./action-menu.tsx";
import { api, invalidateWorkspaceFiles, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { fileActions } from "./file-actions.tsx";
import { FileIcon } from "./file-icon.tsx";
import { buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import type { PierreFileTreeHandle } from "./pierre-file-tree.tsx";
import { knownItems, noticeWorkspaces } from "./project-list-refresh.ts";
import { Select } from "./select.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { Empty, ErrorLine, Loading } from "./ui.tsx";
import { useSettled } from "./workspace-git.ts";

const PierreFileTree = lazyPart(() => import("./pierre-file-tree.tsx"));

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

type ExplorerTarget = { readonly workspace: WorkspaceKey; readonly path: string };

export const FileExplorer = memo(function FileExplorer({
  project,
  editProject,
  findRef,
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
  editProject: () => void;
  findRef: Ref<() => void>;
  active: boolean;
  activeFile?: ExplorerTarget;
  folder?: ExplorerTarget;
  gitByWorkspace: ReadonlyMap<WorkspaceKey, WorkspaceGitInfo>;
  onRefreshGit: () => void;
  pulse: number;
  openChange: (file: WorkspaceFile) => void;
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  useImperativeHandle(
    findRef,
    () => () => {
      if (searchInput.current) searchInput.current.focus();
      else setSearchOpen(true);
    },
    [],
  );
  useLayoutEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
    searchButton.current?.focus();
  };
  useEscapeLayer(active && searchOpen && searchFocused, closeSearch);
  const [filterKey, setFilterKey] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [reveal, setReveal] = useState<ExplorerTarget>();
  const [settledNeedle, setSettledNeedle] = useState("");
  const [hasExpandedSubfolders, setHasExpandedSubfolders] = useState(false);

  const forceRefreshRef = useRef(false);
  const latestPulse = useRef(pulse);
  latestPulse.current = pulse;
  const loadedPulse = useRef(pulse);
  const treeRef = useRef<PierreFileTreeHandle>(null);
  const treeHost = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [row, setRow] = useState(0);

  const selectedWorkspace = workspaceRoot(project.workspaces, filterKey)?.key;
  const cacheKey = `file-tree:${project.id}:${project.workspaceRevision}`;
  const expansionKey =
    selectedWorkspace === undefined ? project.id : JSON.stringify([project.id, selectedWorkspace]);

  const loadTree = useCallback(
    async (signal: AbortSignal) => {
      const refresh = forceRefreshRef.current || loadedPulse.current !== latestPulse.current;
      forceRefreshRef.current = false;
      loadedPulse.current = latestPulse.current;
      const { workspaces } = await api.listProjectFileTree(project.id, {
        ...(refresh ? { refresh: true } : {}),
        signal,
      });
      noticeWorkspaces(project.id, workspaces);
      return workspaces;
    },
    [project.id],
  );

  const treeQuery = useQuery(loadTree, project.updatedAt + pulse, active, {
    cacheKey,
    staleTimeMs: 10_000,
  });
  const loadedTree = useSettled(treeQuery.data);
  const tree = useMemo(
    () => knownItems(project.workspaces, loadedTree ?? []),
    [project.workspaces, loadedTree],
  );

  const changedCount = useMemo(() => {
    let total = 0;
    for (const [workspace, info] of gitByWorkspace) {
      if (!info.isGitRepo) continue;
      if (selectedWorkspace !== undefined && workspace !== selectedWorkspace) continue;
      total += info.entries.length;
    }
    return total;
  }, [gitByWorkspace, selectedWorkspace]);

  const filterChanged = changedOnly && changedCount > 0;

  const treeData = useMemo(
    () =>
      buildPierreTreeData({
        snapshots: tree,
        workspaceCount: project.workspaces.length,
        selectedWorkspace,
        gitByWorkspace,
        changedOnly: filterChanged,
      }),
    [tree, project.workspaces.length, selectedWorkspace, gitByWorkspace, filterChanged],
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
      tree.length < (selectedWorkspace === undefined ? project.workspaces.length : 1) ||
      noSearchMatches);

  useEffect(() => {
    if (!searchOnServer) return;
    const timer = setTimeout(() => setSettledNeedle(search), 100);
    return () => clearTimeout(timer);
  }, [search, searchOnServer]);

  const loadSearch = useCallback(
    async (signal: AbortSignal) => {
      const { files } = await api.listProjectFiles(project.id, {
        q: settledNeedle,
        workspace: selectedWorkspace,
        limit: 100,
        signal,
      });
      noticeWorkspaces(project.id, files);
      return files;
    },
    [project.id, selectedWorkspace, settledNeedle],
  );
  const searching = searchOnServer && search === settledNeedle;
  const searchResult = useQuery(loadSearch, 0, searching, {
    cacheKey: `file-search:${project.id}:${project.workspaceRevision}:${selectedWorkspace ?? ""}:${settledNeedle}`,
    staleTimeMs: 10_000,
  });
  const rankedFiles = useMemo(() => {
    const ranked = searching ? knownItems(project.workspaces, searchResult.data ?? []) : [];
    if (!ranked.length) return undefined;
    const keys = new Set(ranked.map((file) => treeData.toTreePath(file.workspace, file.path)));
    const localChanges = treeData.gitStatus.flatMap(({ path }) => {
      if (keys.has(path) || !path.toLowerCase().includes(needle)) return [];
      const file = treeData.resolveFile(path);
      return file ? [file] : [];
    });
    return [...ranked, ...localChanges];
  }, [searching, searchResult.data, project.workspaces, treeData, needle]);
  const hideTree = noSearchMatches || Boolean(rankedFiles);
  useLayoutEffect(() => {
    if (hideTree && treeHost.current?.contains(document.activeElement)) {
      searchInput.current?.focus({ preventScroll: true });
    }
  }, [hideTree]);
  const selectedRow = rankedFiles ? Math.min(row, rankedFiles.length - 1) : -1;
  const moveRow = (step: number, count: number) => {
    const next = (selectedRow + step + count) % count;
    setRow(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
  };
  const hiddenDirectories = useMemo(
    () =>
      tree
        .filter(
          ({ workspace }) => selectedWorkspace === undefined || workspace === selectedWorkspace,
        )
        .flatMap(({ hidden }) => hidden),
    [tree, selectedWorkspace],
  );
  const loadingTree = !treeQuery.data && !treeQuery.error;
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
    if (selectedWorkspace === undefined && filterKey !== "") {
      setFilterKey("");
    }
  }, [selectedWorkspace, filterKey]);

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
    const directory = file && workspaceRoot(project.workspaces, file.workspace);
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

  const refreshLabel = t(treeQuery.error ? "Retry" : "Refresh files");
  const handleRefresh = useCallback(() => {
    forceRefreshRef.current = true;
    invalidateWorkspaceFiles(project.id);
    onRefreshGit();
  }, [project.id, onRefreshGit]);

  const show = (target: ExplorerTarget) => {
    setQuery("");
    setChangedOnly(false);
    if (selectedWorkspace !== target.workspace) setFilterKey("");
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

  const root = project.workspaces[0];
  if (!root) {
    return (
      <section className="pane file-explorer" aria-label={t("Workspace files")}>
        <button type="button" className="row add-directory" onClick={() => editProject()}>
          <FolderPlus /> {t("Add directory")}
        </button>
      </section>
    );
  }

  const rootName = directoryName(root.path);
  return (
    <section className="pane file-explorer" aria-label={t("Workspace files")}>
      <div className="file-scope">
        {project.workspaces.length > 1 ? (
          <Select
            className="workspace-switcher"
            ariaLabel={t("Switch workspace")}
            value={selectedWorkspace ?? ""}
            options={[
              { value: "", label: t("All workspaces") },
              ...project.workspaces.map(({ path: directory, key }) => ({
                value: key,
                label: directoryName(directory),
                title: directory,
              })),
            ]}
            onChange={setFilterKey}
          />
        ) : (
          <h2 className="workspace-name" title={root.path}>
            {rootName === project.title ? t("Files") : rootName}
          </h2>
        )}
        <button
          type="button"
          ref={searchButton}
          className="icon"
          aria-label={t("Search files")}
          title={shortcutHint(t("Search files"), "files")}
          aria-expanded={searchOpen}
          onClick={searchOpen ? closeSearch : () => setSearchOpen(true)}
        >
          <Search />
        </button>
        {searchOpen && (
          <div className="inspector-search">
            <input
              type="search"
              ref={searchInput}
              name="workspaceFileSearch"
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              aria-label={t("Search workspace files")}
              aria-controls={rankedFiles ? listId : undefined}
              aria-activedescendant={rankedFiles ? `${listId}-${selectedRow}` : undefined}
              placeholder={t("Search files…")}
              value={query}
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
            <button type="button" className="icon" aria-label={t("Close")} onClick={closeSearch}>
              <X />
            </button>
          </div>
        )}
        {changedCount > 0 && (
          <button
            type="button"
            className="git-changed-chip"
            aria-label={t("Show only changed files")}
            title={t("Show only changed files")}
            aria-pressed={filterChanged}
            onClick={() => setChangedOnly((current) => !current)}
          >
            <FileDiff />
            {changedCount}
          </button>
        )}
        <ActionMenu
          label={t("More actions")}
          groups={[
            [
              ...(activeFile
                ? [
                    {
                      label: "Reveal active file" as const,
                      icon: <LocateFixed />,
                      run: () => show({ ...activeFile }),
                    },
                  ]
                : []),
              {
                label: "Collapse folders",
                icon: <ChevronsDownUp />,
                disabled: Boolean(needle) || !hasExpandedSubfolders,
                run: handleCollapseAll,
              },
              { label: "Refresh files", icon: <RefreshCw />, run: handleRefresh },
            ],
          ]}
        />
      </div>
      <ErrorLine message={treeQuery.error} />
      {searching && <ErrorLine message={searchResult.error} />}
      <div className="file-tree-viewport">
        {!loadingTree && treePaths.length > 0 && (
          <div ref={treeHost} className="file-tree-host" hidden={hideTree}>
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
        )}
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
                onPointerMove={({ pointerType, currentTarget }) => {
                  if (pointerType === "touch" || selectedRow === index) return;
                  if (currentTarget.parentElement?.contains(document.activeElement))
                    currentTarget.focus({ preventScroll: true });
                  else setRow(index);
                }}
                onFocus={() => setRow(index)}
                onClick={() => open(file)}
                onContextMenu={(event) => {
                  const path = treeData.toTreePath(file.workspace, file.path);
                  if (path) showPathMenu(event, path);
                }}
              >
                <FileIcon path={file.name} />
                <span className="truncate">{file.name}</span>
                {file.dir && (
                  <span className="truncate" dir="rtl">
                    <bdi dir="ltr">{file.dir}</bdi>
                  </span>
                )}
              </button>
            ))}
          </div>
        ) : loadingTree || (pendingSearch && noSearchMatches) ? (
          <Loading />
        ) : !treePaths.length && !needle && !filterChanged ? (
          <Empty>
            {!treeQuery.error && t("No files to show")}
            <button
              type="button"
              className={treeQuery.error ? "button" : "icon"}
              aria-label={refreshLabel}
              title={refreshLabel}
              onClick={handleRefresh}
            >
              {treeQuery.error ? refreshLabel : <RefreshCw />}
            </button>
          </Empty>
        ) : treePaths.length === 0 ? (
          <Empty>{t("No matching files.")}</Empty>
        ) : (
          <>
            {noSearchMatches && <Empty>{t("No matching files.")}</Empty>}
            {treeData.truncated && !filterChanged && (
              <div className="file-tree-footer">{t("File list is incomplete.")}</div>
            )}
            {hiddenDirectories.length > 0 && !filterChanged && !needle && (
              <details className="file-tree-footer">
                <summary>
                  <ChevronRight aria-hidden="true" />
                  {t("{count} directories not listed", { count: hiddenDirectories.length })}
                </summary>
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
