import { ArrowUp, ChevronRight, Folder, FolderPlus, GitBranch, Search } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";
import { useI18n } from "./i18n.tsx";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

const LIMIT = 200;

export function DirectoryBrowser({
  initialPath,
  close,
  select,
}: {
  initialPath: string;
  close: () => void;
  select: (path: string) => void;
}) {
  const { t } = useI18n();
  const [path, setPath] = useState(initialPath.trim());
  return (
    <Dialog title={t("Browse directories")} onClose={close} className="directory-browser">
      <DirectoryPanel key={path} path={path} navigate={setPath} close={close} select={select} />
    </Dialog>
  );
}

function DirectoryPanel({
  path,
  navigate,
  close,
  select,
}: {
  path: string;
  navigate: (path: string) => void;
  close: () => void;
  select: (path: string) => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [settled, setSettled] = useState("");
  const [folderName, setFolderName] = useState<string>();
  const breadcrumb = useRef<HTMLElement>(null);
  const action = useAction();
  const load = useCallback(
    (signal: AbortSignal) => api.listDirectories({ path, limit: LIMIT }, signal),
    [path],
  );
  const { data, error } = useQuery(load);
  const location = data?.resolvedDir;
  useLayoutEffect(() => {
    const element = breadcrumb.current;
    if (location && element) element.scrollLeft = element.scrollWidth;
  }, [location]);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(filter.trim()), 140);
    return () => clearTimeout(timer);
  }, [filter]);
  const remoteFilter =
    data?.entries.length === LIMIT ||
    settled.startsWith(".") ||
    settled.toLowerCase().startsWith("node_modules")
      ? settled
      : "";
  const loadFiltered = useCallback(
    async (signal: AbortSignal) =>
      !remoteFilter || !location
        ? undefined
        : {
            query: remoteFilter,
            data: await api.listDirectories(
              { path: location, q: remoteFilter, limit: LIMIT },
              signal,
            ),
          },
    [location, remoteFilter],
  );
  const filtered = useQuery(loadFiltered);
  const visible = filtered.data?.query === filter.trim() ? filtered.data?.data.entries : undefined;
  const entries = filterDirectories(visible ?? data?.entries ?? [], filter);
  const crumbs = location ? directoryBreadcrumbs(location) : [];
  const roots = [...(data?.roots ?? []), ...(data?.drives ?? [])];
  return (
    <div className="directory-panel">
      <div className="directory-location">
        <button
          type="button"
          className="icon"
          aria-label={t("Parent directory")}
          disabled={!data?.parentDir}
          onClick={() => data?.parentDir && navigate(data.parentDir)}
        >
          <ArrowUp />
        </button>
        <nav
          ref={breadcrumb}
          className="directory-crumbs scroll"
          aria-label={t("Directory path")}
          title={location}
        >
          {crumbs.map((crumb, index) => (
            <div key={crumb.path} className="directory-crumb">
              {index > 0 && <ChevronRight aria-hidden="true" />}
              <button
                type="button"
                title={crumb.path}
                aria-current={index === crumbs.length - 1 ? "location" : undefined}
                onClick={() => navigate(crumb.path)}
              >
                {crumb.name}
              </button>
            </div>
          ))}
        </nav>
      </div>
      <div className="directory-controls">
        <label className="search">
          <Search />
          <input
            type="search"
            aria-label={t("Filter directories")}
            placeholder={t("Filter directories")}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="button"
          disabled={!location || folderName !== undefined}
          onClick={() => setFolderName("")}
        >
          <FolderPlus /> {t("New folder")}
        </button>
      </div>
      {folderName !== undefined && (
        <form
          className="directory-controls"
          onSubmit={(event) => {
            event.preventDefault();
            if (location && folderName.trim())
              void action.run(async () => {
                const created = await api.createDirectory({
                  parent: location,
                  name: folderName.trim(),
                });
                navigate(created.path);
              });
          }}
        >
          <input
            className="input"
            aria-label={t("Folder name")}
            placeholder={t("Folder name")}
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
          />
          <button type="submit" className="button" disabled={!folderName.trim() || action.busy}>
            {t("Create folder")}
          </button>
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() => setFolderName(undefined)}
          >
            {t("Cancel")}
          </button>
        </form>
      )}
      <ErrorLine
        message={error || filtered.error || (folderName !== undefined ? action.error : undefined)}
      />
      <div className="directory-contents">
        <aside className="directory-shortcuts scroll" aria-label={t("Directory shortcuts")}>
          {roots.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="row"
              title={entry.path}
              onClick={() => navigate(entry.path)}
            >
              <Folder />{" "}
              <span className="truncate">
                {entry.name === "~" ? t("Home directory") : entry.name}
              </span>
            </button>
          ))}
          {!!data?.recent?.length && <h3>{t("Recent workspaces")}</h3>}
          {data?.recent?.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="row"
              title={entry.path}
              onClick={() => navigate(entry.path)}
            >
              <Folder /> <span className="truncate">{entry.name}</span>
            </button>
          ))}
        </aside>
        <div className="directory-entries scroll">
          {!data && !error && <Empty>{t("Loading…")}</Empty>}
          {data && !entries.length && <Empty>{t("No directories found.")}</Empty>}
          {entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="row"
              onClick={() => navigate(entry.path)}
            >
              <Folder />
              <span className="flex-1 truncate">{entry.name}</span>
              {entry.git && (
                <span className="directory-git">
                  <GitBranch /> .git
                </span>
              )}
              <ChevronRight />
            </button>
          ))}
        </div>
      </div>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={!location || action.busy}
          onClick={() => location && select(location)}
        >
          {t("Use this directory")}
        </button>
      </div>
    </div>
  );
}
