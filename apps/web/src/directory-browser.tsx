import { EeveeApiError } from "@eevee/protocol/client";
import { ArrowUp, ChevronRight, Folder, FolderPlus, GitBranch, Search } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";
import { FieldError } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

const LIMIT = 200;

export async function unreachableDirectories(
  error: unknown,
  paths: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!(error instanceof EeveeApiError) || error.error.code !== "not_ready") return new Set();
  const checked = await Promise.all(
    paths.map((path) =>
      api.listDirectories({ path, limit: 1 }).then(
        ({ exactDirectory }) => exactDirectory === null,
        () => true,
      ),
    ),
  );
  return new Set(paths.filter((_, index) => checked[index]));
}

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
  const [creating, setCreating] = useState(false);
  const breadcrumb = useRef<HTMLElement>(null);
  const contents = useRef<HTMLElement>(null);
  const newFolder = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body || document.activeElement?.tagName === "DIALOG")
      contents.current?.focus({ preventScroll: true });
  }, []);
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
          ref={newFolder}
          type="button"
          className="button"
          disabled={!location}
          aria-expanded={creating}
          onClick={() => setCreating(!creating)}
        >
          <FolderPlus /> {t("New folder")}
        </button>
      </div>
      {creating && location && (
        <NewFolder
          parent={location}
          created={navigate}
          cancel={() => {
            newFolder.current?.focus();
            setCreating(false);
          }}
        />
      )}
      <ErrorLine message={error || filtered.error} />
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
        <section
          ref={contents}
          className="directory-entries scroll"
          aria-label={t("Subdirectories")}
          tabIndex={-1}
        >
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
        </section>
      </div>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={!location}
          onClick={() => location && select(location)}
        >
          {t("Use this directory")}
        </button>
      </div>
    </div>
  );
}

function NewFolder({
  parent,
  created,
  cancel,
}: {
  parent: string;
  created: (path: string) => void;
  cancel: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const action = useAction();
  useEffect(() => {
    if (!action.busy) input.current?.focus();
  }, [action.busy]);
  return (
    <form
      className="grid gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || action.busy) return;
        void action.run(async () =>
          created((await api.createDirectory({ parent, name: name.trim() })).path),
        );
      }}
    >
      <div className="directory-controls">
        <input
          ref={input}
          className="input"
          aria-label={t("Folder name")}
          aria-invalid={action.error ? true : undefined}
          aria-describedby={action.error ? errorId : undefined}
          placeholder={t("Folder name")}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            action.clear();
          }}
        />
        <button type="submit" className="button" disabled={!name.trim() || action.busy}>
          {t("Create folder")}
        </button>
        <button type="button" className="button" disabled={action.busy} onClick={cancel}>
          {t("Cancel")}
        </button>
      </div>
      <FieldError id={errorId} message={action.error} />
    </form>
  );
}
