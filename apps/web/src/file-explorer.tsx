import type { ProjectSummary, WorkspaceFile } from "@eevee/protocol";
import { ChevronsDownUp, Folder, LocateFixed, RefreshCw, Search } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, invalidateQueryCache, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import { buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import type { PierreFileTreeHandle } from "./pierre-file-tree.tsx";
import { Select } from "./select.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const PierreFileTree = lazy(() => import("./pierre-file-tree.tsx"));

const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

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
  const [workspacePath, setWorkspacePath] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [treeRevision, setTreeRevision] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [hasExpandedSubfolders, setHasExpandedSubfolders] = useState(false);

  const forceRefreshRef = useRef(false);
  const treeRef = useRef<PierreFileTreeHandle>(null);

  const selectedIndex = project.workspaces.indexOf(workspacePath);
  const selectedWorkspace = project.workspaces[selectedIndex];
  const workspacesSignature = useMemo(() => project.workspaces.join("\0"), [project.workspaces]);
  const cacheKey = `file-tree:${project.id}:${workspacesSignature}`;

  const loadTree = useCallback(
    async (signal: AbortSignal) => {
      const refresh = forceRefreshRef.current;
      forceRefreshRef.current = false;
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

  const treeQuery = useQuery(loadTree, project.updatedAt + treeRevision, active, {
    cacheKey,
    staleTimeMs: 10_000,
  });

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
        snapshots: treeQuery.data?.workspaces ?? [],
        workspaceCount: project.workspaces.length,
        selectedWorkspace: selectedIndex,
        gitByWorkspace,
        changedOnly: filterChanged,
      }),
    [
      treeQuery.data?.workspaces,
      project.workspaces.length,
      selectedIndex,
      gitByWorkspace,
      filterChanged,
    ],
  );

  const activeTreePath = useMemo(
    () => (activeFile ? treeData.toTreePath(activeFile.workspace, activeFile.path) : undefined),
    [activeFile, treeData],
  );

  const needle = query.trim().toLowerCase();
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

  useEffect(() => {
    if (selectedIndex < 0 && workspacePath !== "") {
      setWorkspacePath("");
    }
  }, [selectedIndex, workspacePath]);

  const handleOpenTreePath = useCallback(
    (treePath: string) => {
      const file = treeData.resolveFile(treePath);
      if (file) open(file);
    },
    [treeData, open],
  );

  const handleRefresh = useCallback(() => {
    forceRefreshRef.current = true;
    setRefreshing(true);
    invalidateQueryCache(cacheKey);
    setTreeRevision((current) => current + 1);
    onRefreshGit();
  }, [cacheKey, onRefreshGit]);

  const handleRevealActive = useCallback(() => {
    if (!activeTreePath) return;
    if (query) setQuery("");
    treeRef.current?.revealPath(activeTreePath);
  }, [activeTreePath, query]);

  const handleCollapseAll = useCallback(() => {
    treeRef.current?.collapseAll();
  }, []);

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
              } else if (event.key === "ArrowDown" && !noSearchMatches) {
                event.preventDefault();
                treeRef.current?.focusTree();
              } else if (event.key === "Enter" && matchingFilePaths) {
                const onlyFile = matchingFilePaths.filter((p) => !p.endsWith("/"));
                if (onlyFile.length === 1 && onlyFile[0]) {
                  event.preventDefault();
                  handleOpenTreePath(onlyFile[0]);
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
        {activeTreePath && (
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
      </div>
      <ErrorLine message={treeQuery.error} />
      <div className="file-tree-viewport">
        {!treeQuery.data && !treeQuery.error ? (
          <Empty>{t("Loading…")}</Empty>
        ) : treeData.paths.length === 0 ? (
          <Empty>{t("No files found.")}</Empty>
        ) : (
          <>
            {noSearchMatches && <Empty>{t("No files found.")}</Empty>}
            <div className="file-tree-host" hidden={noSearchMatches}>
              <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
                <PierreFileTree
                  ref={treeRef}
                  projectId={project.id}
                  paths={treeData.paths}
                  gitStatus={treeData.gitStatus}
                  rootDirs={treeData.rootDirs}
                  activePath={activeTreePath}
                  searchQuery={query}
                  changedOnly={filterChanged}
                  onOpenPath={handleOpenTreePath}
                  onExpandedCountChange={setHasExpandedSubfolders}
                />
              </Suspense>
            </div>
            {treeData.truncated && !filterChanged && (
              <div className="file-tree-footer">
                {t("Showing first {shown} of {total} items.", {
                  shown: treeData.paths.length,
                  total: treeData.total,
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
});
