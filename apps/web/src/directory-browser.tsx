import { ArrowLeft, ArrowRight, ArrowUp, FolderPlus, Link2, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import {
  addFiles,
  confirmFiles,
  type Direction,
  isBroadDirectory,
  type PickedFile,
  pickerAddress,
  pickerTarget,
} from "./directory-browser-core.ts";
import { pickerError, useDirectoryListing } from "./directory-browser-listing.ts";
import { Breadcrumbs, Entries, Places, Selection, Sorting } from "./directory-browser-view.tsx";
import { type Problem, ProblemError } from "./error-messages.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";

type WorkspaceProps = { initialPath: string; close: () => void; select: (path: string) => void };
type ReferenceProps = { close: () => void; select: (files: PickedFile[]) => void };

export function DirectoryBrowser(props: WorkspaceProps) {
  return <Picker mode="directories" {...props} />;
}
export function ReferenceBrowser(props: ReferenceProps) {
  return <Picker mode="files" {...props} />;
}

function Picker(
  props: ({ mode: "directories" } & WorkspaceProps) | ({ mode: "files" } & ReferenceProps),
) {
  const { t } = useI18n();
  const references = props.mode === "files";
  const listing = useDirectoryListing(
    props.mode,
    props.mode === "directories" ? props.initialPath.trim() : "",
  );
  const {
    files,
    setFiles,
    child,
    setChild,
    target,
    entries,
    cursor,
    setCursor,
    location,
    query,
    filter,
    loading,
    error,
    data,
  } = listing;
  const [creating, setCreating] = useState(false);
  const [address, setAddress] = useState<string>();
  const [issue, setIssue] = useState<Problem>();
  const [checking, setChecking] = useState(false);
  const check = useRef<AbortController>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef(0);
  const id = useId();
  const active = entries[cursor] ? `${id}-${cursor}` : undefined;
  const selected = new Set(references ? files.map((file) => file.path) : child ? [child] : []);
  const editing = address !== undefined;
  const path = error || loading ? query.path : location;
  const parent = error || loading ? null : data?.parentDir;
  const blocked = checking || loading || !!error || editing || creating;
  const canConfirm = !blocked && (references ? files.length > 0 : !!target);
  const broad =
    target &&
    (isBroadDirectory(target) ||
      data?.roots.some((root) => root.place === "home" && root.path === target));
  useEffect(() => () => check.current?.abort(), []);
  useLayoutEffect(() => {
    if (editing) pathInput.current?.select();
  }, [editing]);
  useLayoutEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  useEscapeLayer(editing || creating || !!filter, () => {
    if (editing) setAddress(undefined);
    else if (creating) setCreating(false);
    else listing.refine("");
    list.current?.focus();
  });
  function close() {
    check.current?.abort();
    props.close();
  }
  function navigate(next: string, direction?: Direction) {
    setIssue(undefined);
    setAddress(undefined);
    setCreating(false);
    anchor.current = 0;
    listing.navigate(next, direction);
    list.current?.focus({ preventScroll: true });
  }
  function edit() {
    setCreating(false);
    setAddress(path);
    pathInput.current?.select();
  }
  function openAddress() {
    const next = pickerAddress(address ?? "", location);
    if (next) navigate(next);
  }
  function back() {
    if (listing.back) navigate(listing.back, error ? undefined : "back");
  }
  function forward() {
    if (listing.forward) navigate(listing.forward, "forward");
  }
  function up() {
    if (parent) navigate(parent);
  }
  function choose(index: number, range: boolean) {
    if (editing || creating || checking) return;
    const entry = entries[index];
    if (!entry) return;
    setIssue(undefined);
    setCursor(index);
    list.current?.focus({ preventScroll: true });
    if (!references) setChild(child === entry.path ? undefined : entry.path);
    else if (range)
      setFiles(
        addFiles(
          files,
          entries.slice(Math.min(index, anchor.current), Math.max(index, anchor.current) + 1),
        ),
      );
    else if (entry.kind === "file")
      setFiles(
        selected.has(entry.path)
          ? files.filter((file) => file.path !== entry.path)
          : addFiles(files, [entry]),
      );
    if (!range) anchor.current = index;
  }
  async function confirm(picked = files) {
    if (blocked || check.current) return;
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    setIssue(undefined);
    const inspect = (path: string) =>
      api.listDirectories({ path, mode: props.mode, inspect: true }, controller.signal);
    try {
      if (props.mode === "files" && picked.length) {
        const verified = await confirmFiles(picked, async (path) => (await inspect(path)).file);
        if (!controller.signal.aborted) props.select(verified);
      } else if (props.mode === "directories" && target) {
        if (pickerTarget(await inspect(target)) !== target)
          throw new ProblemError({ text: "Can’t find {path}.", params: { path: target } });
        if (!controller.signal.aborted) props.select(target);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setIssue(pickerError(reason));
    } finally {
      check.current = null;
      setChecking(false);
    }
  }
  function shortcut(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || checking) return;
    const key = event.key.toLowerCase();
    const ctrl = event.ctrlKey || event.metaKey;
    if ((ctrl && key === "l") || (event.altKey && key === "d")) edit();
    else if (ctrl && key === "f") search.current?.select();
    else if (event.altKey && key === "arrowleft") back();
    else if (event.altKey && key === "arrowright") forward();
    else if (event.altKey && key === "arrowup") up();
    else if (event.target === pathInput.current && key === "enter") openAddress();
    else if (event.target === search.current && (key === "arrowdown" || key === "enter"))
      list.current?.focus();
    else if (event.target === list.current && !editing && !creating) {
      const row = entries[cursor];
      if (key === "backspace") up();
      else if (ctrl && key === "a" && references) setFiles(addFiles(files, entries));
      else if (ctrl && key === "enter" && canConfirm) void confirm();
      else if (!row) return;
      else if (key === " ") choose(cursor, event.shiftKey);
      else if (key === "enter") {
        if (row.kind !== "file") navigate(row.path);
        else {
          const picked = addFiles(files, [row]);
          setFiles(picked);
          void confirm(picked);
        }
      } else {
        const positions: Record<string, number> = {
          arrowdown: cursor + 1,
          arrowup: cursor - 1,
          home: 0,
          end: entries.length - 1,
        };
        const position = positions[key];
        if (position === undefined) return;
        const index = Math.max(0, Math.min(entries.length - 1, position));
        if (event.shiftKey && references) choose(index, true);
        else setCursor(index);
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return (
    <Dialog
      title={t(references ? "Reference local files" : "Choose a workspace folder")}
      onClose={close}
      className="directory-browser"
    >
      <div className="directory-panel" data-mode={props.mode} onKeyDownCapture={shortcut}>
        <div className="directory-location" inert={checking}>
          <div className="flex">
            <button
              type="button"
              className="icon"
              aria-label={t("Go back")}
              title={`${t("Go back")} (Alt + ←)`}
              disabled={!listing.back}
              onClick={back}
            >
              <ArrowLeft />
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("Go forward")}
              title={`${t("Go forward")} (Alt + →)`}
              disabled={!listing.forward}
              onClick={forward}
            >
              <ArrowRight />
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("Parent directory")}
              title={`${t("Parent directory")} (Alt + ↑)`}
              disabled={!parent}
              onClick={up}
            >
              <ArrowUp />
            </button>
          </div>
          {editing ? (
            <div className="directory-address-input">
              <input
                ref={pathInput}
                aria-label={t("Directory path")}
                value={address}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!!error && address === query.path}
                onChange={(event) => setAddress(event.target.value)}
              />
              <button type="button" className="icon" aria-label={t("Open")} onClick={openAddress}>
                <ArrowRight />
              </button>
              <button
                type="button"
                className="icon"
                aria-label={t("Cancel")}
                onClick={() => setAddress(undefined)}
              >
                <X />
              </button>
            </div>
          ) : (
            <Breadcrumbs path={path} open={navigate} edit={edit} />
          )}
          <label className="search">
            <Search />
            <input
              type="search"
              ref={search}
              value={filter}
              aria-label={t("Filter this folder")}
              placeholder={t("Filter this folder")}
              disabled={
                !location ||
                !!error ||
                editing ||
                creating ||
                (!query.q && loading && query.path !== location)
              }
              onChange={(event) => {
                anchor.current = 0;
                setIssue(undefined);
                listing.refine(event.target.value);
              }}
            />
            {filter && (
              <button
                type="button"
                className="icon"
                aria-label={t("Clear")}
                onClick={() => listing.refine("")}
              >
                <X />
              </button>
            )}
          </label>
        </div>
        <div className="directory-contents" inert={checking}>
          <Places data={data} open={navigate} />
          <section className="directory-files">
            <Sorting
              references={references}
              sort={query.sort}
              order={query.order}
              disabled={blocked}
              change={(sort) => {
                anchor.current = 0;
                setIssue(undefined);
                listing.refine(filter, sort);
              }}
            />
            {creating && (
              <NewFolder
                parent={location}
                created={navigate}
                cancel={() => {
                  setCreating(false);
                  list.current?.focus();
                }}
              />
            )}
            <div className="directory-scroll scroll">
              {error && (
                <div className="grid justify-items-start gap-2 p-3">
                  <ErrorLine message={error} />
                  <div className="flex gap-2">
                    <button type="button" className="button" onClick={listing.retry}>
                      {t("Retry")}
                    </button>
                    <button type="button" className="button" onClick={() => navigate("")}>
                      {t("Home directory")}
                    </button>
                  </div>
                </div>
              )}
              <div
                role="listbox"
                aria-label={t("Current directory")}
                aria-multiselectable={references}
                aria-activedescendant={active}
                aria-busy={loading}
                aria-describedby={`${id}-help`}
                ref={list}
                className="directory-entries"
                tabIndex={0}
                data-autofocus
              >
                <Entries
                  id={id}
                  entries={entries}
                  references={references}
                  cursor={cursor}
                  selected={selected}
                  choose={choose}
                  open={navigate}
                  confirm={() => void confirm()}
                />
              </div>
              <span id={`${id}-help`} className="sr-only">
                {t(
                  references
                    ? "Use Space to select files and Enter to open folders or confirm files."
                    : "Use Space to select and Enter to open a folder.",
                )}
              </span>
              {loading ? (
                <Loading />
              ) : (
                !error &&
                (listing.more ? (
                  <button
                    type="button"
                    className="button mx-auto my-2 flex"
                    onClick={() => {
                      list.current?.focus({ preventScroll: true });
                      setCursor(entries.length);
                      listing.loadMore();
                    }}
                  >
                    {t("Load more")}
                  </button>
                ) : (
                  !entries.length && (
                    <Empty>
                      {t(
                        filter
                          ? "No matches found"
                          : references
                            ? "This folder is empty."
                            : "No subfolders. You can choose this folder.",
                      )}
                    </Empty>
                  )
                ))
              )}
            </div>
          </section>
        </div>
        <footer>
          <ErrorLine message={issue} />
          {references ? (
            <Selection
              files={files}
              remove={(path) => {
                if (checking) return;
                setFiles(files.filter((file) => file.path !== path));
                setIssue(undefined);
                list.current?.focus();
              }}
            />
          ) : (
            <>
              <div className="directory-target" aria-live="polite">
                <span>{t("Workspace folder")}</span>
                <strong className="scroll">{(!editing && target) || "—"}</strong>
              </div>
              {broad && !editing && <BroadDirectoryNote />}
            </>
          )}
          <div className="directory-actions">
            {references ? (
              <span>
                <Link2 />
                {t("Only local paths are added. Files aren’t copied.")}
              </span>
            ) : (
              <button
                type="button"
                className="button"
                disabled={blocked}
                aria-expanded={creating}
                onClick={() => setCreating(true)}
              >
                <FolderPlus />
                {t("New folder")}
              </button>
            )}
            <button type="button" className="button ml-auto" onClick={close}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!canConfirm}
              onClick={() => void confirm()}
            >
              {checking
                ? t("Loading…")
                : references
                  ? files.length
                    ? t("Reference files ({count})", { count: files.length })
                    : t("Reference files")
                  : t(child ? "Choose a folder" : "Choose current folder")}
            </button>
          </div>
        </footer>
      </div>
    </Dialog>
  );
}
export function BroadDirectoryNote() {
  const { t } = useI18n();
  return (
    <p className="field-note" role="status">
      {t("Eevee can change any file in this whole home folder or drive.")}
    </p>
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
  const form = useFormAction({ directory_name_invalid: "name", directory_exists: "name" });
  useEffect(() => {
    if (!form.busy) input.current?.focus();
  }, [form.busy]);
  return (
    <form
      {...form.props}
      className="grid gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || form.busy) return;
        void form.run(async () => {
          const folder = await api.createDirectory({ parent, name: name.trim() });
          if (input.current) created(folder.path);
        });
      }}
    >
      <div className="directory-controls">
        <input
          ref={input}
          className="input"
          aria-label={t("Folder name")}
          {...form.field("name")}
          placeholder={t("Folder name")}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            form.reset();
          }}
        />
        <button type="submit" className="button" disabled={!name.trim() || form.busy}>
          {t("Create folder")}
        </button>
        <button type="button" className="button" disabled={form.busy} onClick={cancel}>
          {t("Cancel")}
        </button>
      </div>
      <FieldError id={form.errorId("name")} message={form.issues.name} />
      <ErrorLine message={form.error} />
    </form>
  );
}
