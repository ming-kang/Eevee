import { projectFileRoots, type WorkspaceKey } from "@eevee/protocol";
import {
  Check,
  ChevronDown,
  ChevronsDownUp,
  Eye,
  FileSearch,
  Folder,
  GitCompareArrows,
  LocateFixed,
  RefreshCw,
  Search,
  Square,
  SquareCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction, useAction } from "../../lib/workbench-actions.ts";
import { rootLabels } from "../../lib/workspace-labels.ts";
import type { ProjectRoute } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import {
  Button,
  EmptyState,
  ErrorBanner,
  IconButton,
  MenuButton,
  type MenuItem,
  Spinner,
} from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { edits, useDraftPaths } from "./drafts.ts";
import { useLabels } from "./labels.ts";
import { fileRoute } from "./TreeItem.tsx";
import { type TreeHandle, TreeList } from "./TreeList.tsx";
import {
  buildIndex,
  fileMatches,
  ordinaryOpenIds,
  parents,
  rowId,
  type TreeRow,
  visibleRows,
} from "./tree-model.ts";
import { useDirectoryBrowser } from "./use-directory-browser.ts";
import { onReveal, type RevealRequest, useWorkspace } from "./workspace.ts";
import "./tree.css";

function readExpanded(key: string) {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (Array.isArray(stored))
      return new Set(stored.filter((entry): entry is string => typeof entry === "string"));
  } catch {}
  return new Set<string>();
}
export function FilesTreePanel({ active }: SurfaceProps) {
  const route = useProjectRoute();
  return <ProjectFiles key={route.projectId} route={route} active={active} />;
}
function ProjectFiles({ route, active }: { route: ProjectRoute; active: boolean }) {
  const { projectId, ws, path, view } = route;
  const t = useLabels();
  const { project, projects, git, pulse, error, refresh } = useWorkspace(projectId, active);
  const roots = useMemo(() => (project ? projectFileRoots(project) : undefined), [project]);
  const names = useMemo(() => rootLabels(roots ?? [], t.projectFiles), [roots, t.projectFiles]);
  const drafts = useDraftPaths(projectId);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (edits.hasUnsynced()) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const [scope, setScope] = useState<WorkspaceKey>();
  const workspace =
    scope && names.has(scope) ? scope : roots?.length === 1 ? roots[0]?.key : undefined;
  const [search, setSearch] = useState(false);
  const [focus, setFocus] = useState(false);
  const [query, setQuery] = useState("");
  const [settled, setSettled] = useState("");
  const [match, setMatch] = useState<string>();
  const [changed, setChanged] = useState(false);
  const [request, setRequest] = useState<RevealRequest>();
  const [locating, setLocating] = useState(false);
  const tree = useRef<TreeHandle>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = `eevee:files:expanded:${projectId}`;
  const [expanded, setExpanded] = useState(() => readExpanded(key));
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const current = view === "file" && ws && path ? rowId({ workspace: ws, path }) : undefined;
  const searchFiles = () => {
    setSearch(true);
    setFocus(true);
  };
  const closeSearch = useCallback(() => {
    setQuery("");
    setSearch(false);
    setFocus(false);
    setMatch(undefined);
  }, []);
  useAction("file-search", searchFiles);
  useLayoutEffect(() => {
    if (active && focus && input.current) {
      input.current.focus();
      input.current.select();
      setFocus(false);
    }
  }, [active, focus]);
  useLayoutEffect(
    () =>
      onReveal((target) => {
        if (target.projectId === projectId) {
          setRequest(target);
          setLocating(true);
        }
      }),
    [projectId],
  );
  useLayoutEffect(() => {
    if (view !== "file" || !ws || !path) {
      setRequest(undefined);
      return;
    }
    setRequest({ workspace: ws, path, projectId });
    setLocating(true);
  }, [view, ws, path, projectId]);
  const directoryKey = `${projectId}/${project?.workspaceRevision}`;
  const listing = useQuery(directoryKey, active && !!roots?.length, (signal) =>
    client.listProjectFileTree(projectId, { signal, refresh: pulse > 0 || undefined }),
  );
  const snapshots = listing.data?.workspaces;
  const filtered = query.trim();
  const browser = useDirectoryBrowser(
    projectId,
    roots,
    `${directoryKey}/${workspace}`,
    pulse,
    active,
    !filtered && !changed,
  );
  const index = useMemo(
    () =>
      buildIndex(roots ?? [], snapshots ?? [], git ?? [], request, browser.pages, t.projectFiles),
    [roots, snapshots, git, request, browser.pages, t.projectFiles],
  );
  useEffect(() => {
    if (!snapshots) return;
    try {
      const ordinary = [...expanded].filter((id) => index.rows.get(id)?.ignored === false);
      sessionStorage.setItem(key, JSON.stringify(ordinary));
    } catch {}
  }, [key, expanded, index, snapshots]);
  const activeRoots = snapshots?.filter((root) => !workspace || root.workspace === workspace) ?? [];
  const changedCount = index.changes.filter(
    (row) => !workspace || row.workspace === workspace,
  ).length;
  const partial = activeRoots.some(
    (root) => root.truncated || (browser.pages && root.hiddenTruncated),
  );
  const changeMode = changed;
  const openIds = useMemo(
    () =>
      changeMode
        ? new Set(
            [...index.rows.values()]
              .filter((row) => row.directory && row.changed && !collapsed.has(row.id))
              .map((row) => row.id),
          )
        : ordinaryOpenIds(index, expanded, request),
    [changeMode, index, collapsed, expanded, request],
  );
  const local = useMemo(
    () =>
      !filtered
        ? visibleRows(index, workspace, openIds, changeMode)
        : fileMatches(index, workspace, changeMode, filtered),
    [filtered, index, workspace, openIds, changeMode],
  );
  const remote = active && !!filtered && !changeMode && (partial || !local.length);
  useEffect(() => {
    if (!remote) return;
    const timer = setTimeout(() => setSettled(filtered), 120);
    return () => clearTimeout(timer);
  }, [remote, filtered]);
  const results = useQuery(
    `${directoryKey}/${workspace}/${settled}`,
    remote && filtered === settled,
    (signal) => client.listProjectFiles(projectId, { q: settled, workspace, limit: 100, signal }),
  );
  const files = remote && filtered === settled ? results.data?.files : undefined;
  const rows = useMemo(
    () => (files?.length ? fileMatches(index, workspace, false, filtered, files) : local),
    [files, index, workspace, filtered, local],
  );
  const selected = match
    ? Math.max(
        0,
        rows.findIndex((row) => row.id === match),
      )
    : 0;
  useLayoutEffect(() => {
    if (filtered) tree.current?.show(selected);
  }, [filtered, selected]);
  useEffect(() => {
    if (active && pulse > 0) listing.refresh();
  }, [active, pulse, listing.refresh]);
  useLayoutEffect(() => {
    if (!active || !locating || !request || !snapshots) return;
    const id = rowId(request);
    const target = index.rows.get(id);
    if (!target) {
      setLocating(false);
      return;
    }
    if (workspace && workspace !== target.workspace) {
      setScope(target.workspace);
      return;
    }
    if (changeMode && !target.changed) {
      setChanged(false);
      return;
    }
    if (filtered) {
      closeSearch();
      return;
    }
    const required = parents(target);
    if (target.directory) required.push(id);
    if (required.some((item) => !(changeMode ? openIds : expanded).has(item))) {
      if (changeMode)
        setCollapsed((prev) => new Set([...prev].filter((item) => !required.includes(item))));
      else setExpanded((prev) => new Set([...prev, ...required]));
      return;
    }
    tree.current?.show(rows.findIndex((row) => row.id === id));
    setLocating(false);
  }, [
    active,
    locating,
    request,
    snapshots,
    workspace,
    index,
    changeMode,
    openIds,
    expanded,
    rows,
    filtered,
    closeSearch,
  ]);
  const open = (row: TreeRow) => {
    closeSearch();
    setRequest({ projectId, workspace: row.workspace, path: row.path });
    setLocating(true);
    navigate(fileRoute(projectId, row, changeMode));
  };
  const toggle = (row: TreeRow) => {
    const closing = openIds.has(row.id);
    if (row.notice || (!closing && browser.pages && row.ignored)) {
      browser.load(row);
      return;
    }
    if (closing && browser.pages) browser.clear(row.id);
    const edit = changeMode ? setCollapsed : setExpanded;
    edit((previous) => {
      const next = new Set(previous);
      for (const id of row.chain ?? [row.id]) {
        if (closing !== changeMode) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };
  if (!project)
    return projects.error ? (
      <ErrorBanner error={projects.error} onRetry={projects.refresh} />
    ) : (
      <Spinner />
    );
  if (!roots?.length)
    return (
      <EmptyState
        title={t.files}
        action={
          <Button onClick={() => navigate({ projectId, view: "settings", section: "project" })}>
            {t.setup}
          </Button>
        }
      />
    );
  const switchRoot = (id?: WorkspaceKey) => {
    setScope(id);
    setChanged(false);
    closeSearch();
  };
  const choices: MenuItem[] = roots.map((root) => ({
    label: names.get(root.key) ?? root.path,
    icon: workspace === root.key ? <Check size={15} /> : <Folder size={15} />,
    onSelect: () => switchRoot(root.key),
  }));
  if (roots.length > 1)
    choices.unshift({
      label: t.all,
      icon: !workspace ? <Check size={15} /> : <Folder size={15} />,
      onSelect: () => switchRoot(),
    });
  const scopeName = workspace ? names.get(workspace) : t.all;
  const menu: MenuItem[] = [
    { label: t.quick, icon: <FileSearch size={15} />, onSelect: () => runAction("quick-open") },
    {
      label: t.collapse,
      icon: <ChevronsDownUp size={15} />,
      onSelect: () => {
        closeSearch();
        if (changeMode) setCollapsed(new Set(index.rows.keys()));
        else {
          browser.clear();
          setExpanded(new Set());
        }
      },
    },
    {
      label: t.refresh,
      icon: <RefreshCw size={15} />,
      onSelect: () => {
        browser.clear();
        refresh();
      },
    },
  ];
  if (request)
    menu.push({
      label: t.locate,
      icon: <LocateFixed size={15} />,
      onSelect: () => setLocating(true),
    });
  if (drafts !== "[]") {
    menu.push(
      "separator",
      { label: t.unsaved, disabled: true, onSelect: () => {} },
      ...edits.list(projectId).map(({ workspace, path }) => ({
        label: `${names.get(workspace) ?? workspace} / ${path}`,
        onSelect: () => navigate({ projectId, view: "file" as const, ws: workspace, path }),
      })),
    );
  }
  menu.push("separator", {
    label: t.hidden,
    checked: browser.enabled,
    icon: browser.enabled ? <SquareCheck size={15} /> : <Square size={15} />,
    onSelect: () => {
      if (!browser.enabled) {
        closeSearch();
        setChanged(false);
      }
      browser.display(!browser.enabled);
    },
  });
  const searching = remote && (settled !== filtered || results.loading);
  return (
    <section aria-label={t.files} className="ft-panel panel-stack">
      <div className="ft-tools">
        <MenuButton
          label={`${t.scope} · ${scopeName}`}
          items={choices}
          size="sm"
          className="ft-workspace"
        >
          <span className="ft-workspace-kind">{t.files}</span>
          <span
            className="ft-workspace-label"
            title={roots.find((root) => root.key === workspace)?.path}
          >
            {scopeName}
          </span>
          <ChevronDown size={13} />
        </MenuButton>
        <IconButton
          size="sm"
          ref={trigger}
          aria-label={t.search}
          aria-expanded={search}
          onClick={search ? closeSearch : searchFiles}
        >
          <Search size={15} />
        </IconButton>
        {(changedCount > 0 || changed) && (
          <Button
            className="ft-changes"
            size="sm"
            title={`${t.changes} · ${changedCount}`}
            aria-label={`${t.changes} · ${changedCount}`}
            aria-pressed={changeMode}
            onClick={() => {
              setChanged(!changeMode);
              setCollapsed(new Set());
              setMatch(undefined);
            }}
          >
            <GitCompareArrows size={15} />
            <span>{changedCount}</span>
          </Button>
        )}
        {browser.enabled && (
          <IconButton
            className="ft-eye"
            size="sm"
            title={t.hideIgnored}
            aria-label={t.hideIgnored}
            aria-pressed={true}
            onClick={(event) => {
              event.currentTarget.parentElement
                ?.querySelector<HTMLButtonElement>(".ft-more")
                ?.focus({ preventScroll: true });
              browser.display(false);
            }}
          >
            <Eye size={15} />
          </IconButton>
        )}
        <MenuButton className="ft-more" label={t.treeMenu} size="sm" items={menu} />
      </div>
      {search && (
        <div className="ft-filter">
          <Search size={14} />
          <input
            ref={input}
            aria-label={t.filter}
            placeholder={t.filter}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setMatch(undefined);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                closeSearch();
                trigger.current?.focus();
              } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && rows.length) {
                if (!filtered) tree.current?.show(0, true);
                else {
                  const at =
                    (selected + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
                  setMatch(rows[at]?.id);
                }
              } else if (event.key === "Enter" && filtered && rows[selected]) open(rows[selected]);
              else return;
              event.preventDefault();
            }}
          />
          <IconButton
            title={t.close}
            size="sm"
            onClick={() => {
              closeSearch();
              trigger.current?.focus();
            }}
          >
            <X size={14} />
          </IconButton>
        </div>
      )}
      {listing.error !== undefined && <ErrorBanner error={listing.error} onRetry={refresh} />}
      {error !== undefined && <ErrorBanner title={t.gitError} error={error} onRetry={refresh} />}
      {remote && settled === filtered && results.error !== undefined && (
        <ErrorBanner error={results.error} onRetry={results.refresh} />
      )}
      {partial && !changeMode && (
        <p className="ft-notice" role="status">
          {t.partial}
        </p>
      )}
      {(!snapshots && listing.loading) || (searching && !rows.length) ? (
        <div className="ft-loading">
          <Spinner />
        </div>
      ) : !rows.length && !listing.error ? (
        <EmptyState title={filtered ? t.none : changeMode ? t.clean : t.empty} />
      ) : null}
      <TreeList
        ref={tree}
        active={active}
        projectId={projectId}
        roots={roots}
        rows={rows}
        expanded={openIds}
        toggle={toggle}
        filtered={!!filtered}
        changedOnly={changeMode}
        match={selected}
        current={request?.directory ? rowId(request) : current}
        scopeKey={`${directoryKey}/${workspace}`}
        open={open}
      />
    </section>
  );
}
