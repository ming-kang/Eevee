import type { DirectoryEntry, ListDirectoriesResponse } from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Download,
  FileArchive,
  FileText,
  Folder,
  FolderGit2,
  HardDrive,
  House,
  Link2,
  Monitor,
  Pencil,
  X,
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { directoryBreadcrumbs, type PickedFile } from "./directory-browser-core.ts";
import type { Sort } from "./directory-browser-listing.ts";
import { formatBytes } from "./document-text.ts";
import { FileIcon } from "./file-icon.tsx";
import { useI18n } from "./i18n.tsx";

export function Breadcrumbs({
  path,
  open,
  edit,
}: {
  path: string;
  open: (path: string) => void;
  edit: () => void;
}) {
  const { t } = useI18n();
  const crumbs = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = crumbs.current;
    if (!path || !bar) return;
    const revealFolder = () => {
      bar.scrollLeft = bar.scrollWidth;
    };
    revealFolder();
    const resize = new ResizeObserver(revealFolder);
    resize.observe(bar);
    return () => resize.disconnect();
  }, [path]);
  return (
    <div className="directory-address">
      <nav
        className="directory-crumbs scroll"
        ref={crumbs}
        aria-label={t("Directory path")}
        title={path}
      >
        {directoryBreadcrumbs(path).map((crumb, i) => (
          <div className="directory-crumb" key={crumb.path}>
            {i ? <ChevronRight /> : <HardDrive />}
            <button
              type="button"
              title={crumb.path}
              aria-current={path === crumb.path ? "location" : undefined}
              onClick={() => open(crumb.path)}
            >
              {crumb.name}
            </button>
          </div>
        ))}
      </nav>
      <button
        className="directory-edit"
        type="button"
        aria-label={t("Enter path")}
        title={`${t("Enter path")} (Ctrl + L)`}
        onClick={edit}
      >
        <Pencil />
      </button>
    </div>
  );
}

const places = {
  system: HardDrive,
  home: House,
  downloads: Download,
  documents: FileText,
  desktop: Monitor,
};
export function Places({
  data,
  open,
}: {
  data?: ListDirectoriesResponse;
  open: (path: string) => void;
}) {
  const { t } = useI18n();
  function place(entry: DirectoryEntry) {
    const Icon = entry.place ? places[entry.place] : entry.path === entry.name ? HardDrive : Folder;
    const labels = {
      system: t("System drive ({path})", { path: entry.path }),
      home: `${t("Home directory")} ~`,
      downloads: t("Downloads"),
      documents: t("Documents"),
      desktop: t("Desktop"),
    };
    return (
      <button
        key={entry.path}
        type="button"
        className="row"
        title={entry.path}
        aria-current={data?.resolvedDir === entry.path}
        onClick={() => open(entry.path)}
      >
        <Icon />
        <span className="truncate">{entry.place ? labels[entry.place] : entry.name}</span>
      </button>
    );
  }
  return (
    <aside className="directory-shortcuts scroll" aria-label={t("Directory shortcuts")}>
      <h3>{t("Common locations")}</h3>
      {data?.roots.map(place)}
      {data?.drives?.map(place)}
      {!!data?.recent?.length && (
        <>
          <h3>{t("Recent workspaces")}</h3>
          {data.recent.map(place)}
        </>
      )}
    </aside>
  );
}

export function Sorting({
  references,
  sort,
  order,
  change,
  disabled,
}: {
  references: boolean;
  sort: Sort;
  order: "asc" | "desc";
  change: (sort: Sort) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const Arrow = order === "asc" ? ArrowUp : ArrowDown;
  const field = (key: Sort, label: string) => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={key === sort}
      onClick={() => change(key)}
    >
      {label}
      {sort === key && <Arrow aria-label={order === "asc" ? t("Ascending") : t("Descending")} />}
    </button>
  );
  return (
    <div className="directory-columns directory-sort">
      {field("name", t("Name"))}
      {field("modifiedAt", t("Date modified"))}
      {references && field("size", t("Size"))}
    </div>
  );
}

function EntryIcon({ entry }: { entry: DirectoryEntry }) {
  if (entry.kind !== "file") return entry.git ? <FolderGit2 /> : <Folder />;
  if (/\.(zip|rar|tar|gz|7z)$/i.test(entry.name)) return <FileArchive />;
  return <FileIcon path={entry.name} />;
}

export function Entries({
  id,
  entries,
  cursor,
  references,
  selected,
  choose,
  open,
  confirm,
}: {
  id: string;
  entries: DirectoryEntry[];
  cursor: number;
  references: boolean;
  selected: Set<string>;
  choose: (index: number, range: boolean) => void;
  open: (path: string) => void;
  confirm: () => void;
}) {
  const { t, locale } = useI18n();
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    [locale],
  );
  return entries.map((entry, index) => {
    const file = entry.kind === "file";
    const picked = selected.has(entry.path);
    return (
      <div
        key={entry.path}
        id={`${id}-${index}`}
        className="directory-columns directory-entry"
        role="option"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && !file) open(entry.path);
          else if (event.key === " ") choose(index, event.shiftKey);
          else return;
          event.preventDefault();
        }}
        aria-selected={picked}
        data-active={cursor === index || undefined}
        title={entry.path}
        onClick={(event) => {
          if (event.detail > 1) return;
          if (!file && references) open(entry.path);
          else choose(index, event.shiftKey);
        }}
        onDoubleClick={() => {
          if (!file) open(entry.path);
          else if (picked) confirm();
        }}
      >
        <span className="directory-name">
          {references && (
            <span className={file ? "directory-check" : "size-4 shrink-0"}>
              {picked && <Check />}
            </span>
          )}
          <EntryIcon entry={entry} />
          <span className="truncate">{entry.name}</span>
          {entry.git && <span className="directory-git">.git</span>}
        </span>
        <span className="directory-time">
          {entry.modifiedAt !== undefined && date.format(entry.modifiedAt)}
        </span>
        {file ? (
          <span className="directory-size">
            {entry.size !== undefined && formatBytes(entry.size)}
          </span>
        ) : (
          <button
            type="button"
            className="icon"
            tabIndex={-1}
            title={t("Open {name}", { name: entry.name })}
            aria-label={t("Open {name}", { name: entry.name })}
            onClick={(event) => {
              event.stopPropagation();
              open(entry.path);
            }}
          >
            <ChevronRight />
          </button>
        )}
      </div>
    );
  });
}

export function Selection({
  files,
  remove,
}: {
  files: PickedFile[];
  remove: (path: string) => void;
}) {
  const { t } = useI18n();
  const tray = useRef<HTMLDivElement>(null);
  const names = new Map<string, number>();
  for (const { name } of files) names.set(name, (names.get(name) ?? 0) + 1);
  useLayoutEffect(() => {
    if (files.length)
      tray.current?.lastElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [files]);
  return (
    <div className="directory-selection scroll" ref={tray} aria-live="polite">
      {!files.length && t("Select one or more files")}
      {files.map(({ name, path }) => (
        <span className="directory-chip" key={path} title={path}>
          <Link2 />
          <span>{names.get(name) === 1 ? name : path}</span>
          <button
            type="button"
            className="icon"
            aria-label={t("Remove {name}", { name: path })}
            onClick={() => remove(path)}
          >
            <X />
          </button>
        </span>
      ))}
    </div>
  );
}
