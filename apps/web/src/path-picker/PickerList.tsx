import type { DirectoryEntry } from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Clock3,
  File,
  Folder,
  GitBranch,
  HardDrive,
  House,
  MapPin,
} from "lucide-react";
import { type RefObject, useId, useLayoutEffect } from "react";
import { useLocale } from "../i18n.ts";
import { Button, Spinner } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { pickerLabels, type Sort } from "./picker-model.ts";
import type { useListing } from "./use-listing.ts";

type Listing = ReturnType<typeof useListing>;
export function Places({ data, go }: { data: Listing; go: (path: string) => void }) {
  const t = useLabels();
  function group(title: string, items: DirectoryEntry[] | undefined, Icon: typeof Clock3) {
    if (!items?.length) return null;
    const names = pickerLabels(items);
    return (
      <div>
        <strong>{title}</strong>
        {items.map((item, index) => {
          const PlaceIcon = item.place === "home" ? House : Icon;
          return (
            <Button
              key={item.path}
              title={item.path}
              aria-current={item.path === data.location ? "location" : undefined}
              size="sm"
              onClick={() => go(item.path)}
            >
              <PlaceIcon size={14} />
              <span>
                {item.place && item.place !== "system"
                  ? t[item.place]
                  : (names[index] ?? item.name)}
              </span>
            </Button>
          );
        })}
      </div>
    );
  }
  return (
    <aside className="pp-places">
      {group(t.places, data.page?.roots, MapPin)}
      {group(t.drives, data.page?.drives, HardDrive)}
      {group(t.recent, data.page?.recent, Clock3)}
    </aside>
  );
}

function bytes(size: number) {
  const i = size ? Math.min(4, Math.floor(Math.log10(size) / 3)) : 0;
  return `${Number((size / 1000 ** i).toFixed(1))} ${["B", "KB", "MB", "GB", "TB"][i]}`;
}

export function PickerList({
  data,
  files,
  list,
  choose,
  go,
  sort,
  blocked,
}: {
  data: Listing;
  files: boolean;
  list: RefObject<HTMLDivElement | null>;
  choose: (index: number, range: boolean) => void;
  go: (path: string) => void;
  sort: (sort: Sort) => void;
  blocked: boolean;
}) {
  const id = useId();
  const t = useLabels();
  const locale = useLocale();
  const { entries, cursor, loading, error, query } = data;
  const selected = new Set(files ? data.files.map((file) => file.path) : [data.child]);
  const active = entries[cursor] ? `${id}-${cursor}` : undefined;
  useLayoutEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  function heading(key: Sort) {
    const Icon = query.order === "asc" ? ArrowUp : ArrowDown;
    return (
      <Button size="sm" disabled={blocked} className={`pp-${key}`} onClick={() => sort(key)}>
        <span>{t[key]}</span>
        {key === query.sort && <Icon size={12} />}
      </Button>
    );
  }
  return (
    <div className="pp-list-panel" data-files={files}>
      <div className="pp-grid pp-heading">
        {heading("name")}
        {files && heading("size")}
        {heading("modifiedAt")}
      </div>
      <div className="pp-scroll">
        <div
          tabIndex={0}
          className="pp-list"
          role="listbox"
          aria-label={t.folder}
          aria-multiselectable={files}
          aria-busy={loading}
          aria-activedescendant={active}
          aria-describedby={`${id}-help`}
          ref={list}
        >
          {entries.map((entry, i) => {
            const dir = entry.kind !== "file";
            const picked = selected.has(entry.path);
            const Icon = picked ? Check : dir ? Folder : File;
            return (
              <button
                key={entry.path}
                id={`${id}-${i}`}
                type="button"
                className="pp-grid pp-row"
                role="option"
                tabIndex={-1}
                aria-selected={picked}
                data-active={cursor === i}
                title={entry.path}
                onClick={(event) => {
                  if (
                    dir &&
                    (files ||
                      event.detail >= 2 ||
                      (event.target instanceof Element && event.target.closest(".pp-next")))
                  )
                    go(entry.path);
                  else if (event.detail < 2) choose(i, event.shiftKey);
                }}
              >
                <span className="pp-name">
                  <Icon size={16} />
                  <span>{entry.name}</span>
                  {entry.git && <GitBranch size={12} />}
                </span>
                {files && (
                  <span className="pp-size">
                    {entry.size === undefined ? "" : bytes(entry.size)}
                  </span>
                )}
                <span className="pp-modifiedAt">
                  {entry.modifiedAt === undefined
                    ? ""
                    : new Date(entry.modifiedAt).toLocaleDateString(locale)}
                </span>
                {dir && (
                  <span className="pp-next">
                    <ChevronRight size={14} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <span id={`${id}-help`} hidden>
          {t.keyboard}
        </span>
        {loading ? (
          <div className="pp-state">
            <Spinner />
            {t.loading}
          </div>
        ) : error ? (
          <div className="pp-state">
            <span role="alert">{error}</span>
            <Button size="sm" onClick={data.retry}>
              <span>{t.retry}</span>
            </Button>
            <Button size="sm" onClick={() => go("")}>
              <span>{t.home}</span>
            </Button>
          </div>
        ) : data.more ? (
          <Button
            className="pp-more"
            onClick={() => {
              data.setCursor(entries.length);
              data.more?.();
              list.current?.focus();
            }}
          >
            <span>{t.more}</span>
          </Button>
        ) : (
          !entries.length && (
            <div className="pp-state">{query.q ? t.noMatch : files ? t.empty : t.noFolders}</div>
          )
        )}
      </div>
    </div>
  );
}
