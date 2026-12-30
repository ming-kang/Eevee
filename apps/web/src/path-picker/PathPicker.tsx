import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  FolderPlus,
  Pencil,
  Search,
  X,
} from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { Button, Dialog, IconButton } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { PickerList, Places } from "./PickerList.tsx";
import {
  addFiles,
  address,
  broad,
  crumbs,
  type Direction,
  type LocalFile,
  pickerLabels,
  type Sort,
  verifyFiles,
} from "./picker-model.ts";
import { useListing } from "./use-listing.ts";
import "./path-picker.css";

type DirectoryProps = {
  initialPath: string;
  onClose: () => void;
  onSelect: (path: string) => void;
};
type FilesProps = { onClose: () => void; onSelect: (files: LocalFile[]) => void };
export function DirectoryPicker(props: DirectoryProps) {
  return <Picker {...props} mode="directories" />;
}
export function FilePicker(props: FilesProps) {
  return <Picker {...props} mode="files" />;
}

function Picker(
  props: (DirectoryProps & { mode: "directories" }) | (FilesProps & { mode: "files" }),
) {
  const t = useLabels();
  const files = props.mode === "files";
  const data = useListing(props.mode, props.mode === "directories" ? props.initialPath : "");
  const { cursor, entries, query, location, target } = data;
  const names = useMemo(() => pickerLabels(data.files), [data.files]);
  const [path, setPath] = useState<string>();
  const [folder, setFolder] = useState<string>();
  const [problem, setProblem] = useState("");
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const trail = useRef<HTMLDivElement>(null);
  const anchor = useRef(0);
  const editing = path !== undefined;
  const creating = folder !== undefined;
  const blocked = pending || data.loading || !!data.error || editing || creating;
  const canConfirm = !blocked && (files ? !!data.files.length : !!target);
  const current = data.error || data.loading ? query.path : location;
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => list.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      controller.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    if (editing || creating) field.current?.select();
    if (trail.current && trail.current.title === current)
      trail.current.scrollLeft = trail.current.scrollWidth;
  }, [current, editing, creating]);
  function close() {
    controller.current?.abort();
    props.onClose();
  }
  function reset() {
    setProblem("");
    setPath(undefined);
    setFolder(undefined);
    anchor.current = 0;
    list.current?.focus({ preventScroll: true });
  }
  function go(path: string, move?: Direction) {
    if (!pending) {
      reset();
      data.go(path, move);
    }
  }
  function refine(q: string, sort?: Sort) {
    setProblem("");
    anchor.current = 0;
    data.filter(q, sort);
  }
  function edit() {
    setFolder(undefined);
    setPath(current);
    field.current?.select();
  }
  function open() {
    const next = address(path ?? "", location);
    if (next) go(next);
  }
  function choose(index: number, range: boolean) {
    const row = entries[index];
    if (blocked || !row) return;
    data.setCursor(index);
    list.current?.focus({ preventScroll: true });
    setProblem("");
    if (!files) data.setChild(data.child === row.path ? "" : row.path);
    else if (range)
      data.setFiles(
        addFiles(
          data.files,
          entries.slice(Math.min(anchor.current, index), Math.max(anchor.current, index) + 1),
        ),
      );
    else if (row.kind === "file")
      data.setFiles(
        data.files.some((f) => f.path === row.path)
          ? data.files.filter((f) => f.path !== row.path)
          : addFiles(data.files, [row]),
      );
    if (!range) anchor.current = index;
  }
  async function execute(action: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const c = new AbortController();
    controller.current = c;
    setPending(true);
    setProblem("");
    try {
      await action(c.signal);
    } catch (error) {
      if (!c.signal.aborted) setProblem(errorDetail(error));
    } finally {
      controller.current = null;
      if (!c.signal.aborted) setPending(false);
    }
  }
  function create() {
    const name = folder?.trim();
    if (!name || !location) return;
    void execute(async (signal) => {
      const result = await client.createDirectory({ parent: location, name }, signal);
      if (!signal.aborted) go(result.path);
    });
  }
  function confirm(selected = data.files) {
    if (blocked) return;
    void execute(async (signal) => {
      const inspect = (path: string) =>
        client.listDirectories({ path, mode: props.mode, inspect: true }, signal);
      if (props.mode === "files" && selected.length) {
        const checked = await verifyFiles(
          selected,
          async (path) => (await inspect(path)).file,
          t.changed,
          signal,
        );
        if (!signal.aborted) props.onSelect(checked);
      } else if (props.mode === "directories" && target) {
        const result = await inspect(target);
        if (result.resolvedDir !== target || result.exactDirectory !== target)
          throw new Error(`${t.changed} · ${target}`);
        if (!signal.aborted) props.onSelect(target);
      }
    });
  }
  function shortcut(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || pending || e.defaultPrevented)
      return;
    const key = e.key.toLowerCase(),
      mod = e.ctrlKey || e.metaKey;
    const row = entries[cursor];
    if (key === "escape") {
      if (editing || creating) reset();
      else if (query.q) refine("");
      else return;
    } else if ((mod && key === "l") || (e.altKey && key === "d")) edit();
    else if (mod && !e.altKey && !e.shiftKey && key === "f" && !search.current?.disabled)
      search.current?.select();
    else if (e.altKey && key === "arrowleft" && data.back)
      go(data.back, data.error ? undefined : "back");
    else if (e.altKey && key === "arrowright" && data.forward) go(data.forward, "forward");
    else if (e.altKey && key === "arrowup" && data.parent) go(data.parent);
    else if (e.target === field.current && key === "enter") {
      if (creating) create();
      else open();
    } else if (e.target === search.current && (key === "enter" || key === "arrowdown"))
      list.current?.focus();
    else if (mod && key === "enter" && canConfirm) confirm();
    else if (e.target === list.current && !blocked) {
      if (key === "backspace" && data.parent) go(data.parent);
      else if (mod && key === "a" && files) data.setFiles(addFiles(data.files, entries));
      else if (cursor === -1 && key === "enter" && canConfirm) confirm();
      else if (!entries.length) return;
      else if (key === " " && row) choose(cursor, e.shiftKey);
      else if (key === "enter" && row) {
        if (row.kind !== "file") go(row.path);
        else {
          const selected = addFiles(data.files, [row]);
          data.setFiles(selected);
          confirm(selected);
        }
      } else {
        const positions: Record<string, number> = {
          arrowdown: cursor + 1,
          arrowup: cursor - 1,
          home: 0,
          end: entries.length - 1,
          pagedown: cursor + 10,
          pageup: cursor - 10,
        };
        const pos = positions[key];
        if (pos === undefined) return;
        const index = Math.min(entries.length - 1, Math.max(0, pos));
        if (e.shiftKey && files) choose(index, true);
        else data.setCursor(index);
      }
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  return (
    <Dialog
      open
      width="lg"
      title={files ? t.files : t.directory}
      onClose={close}
      className="pp-dialog"
    >
      <form
        className="pp-body"
        aria-label={files ? t.files : t.directory}
        onKeyDown={shortcut}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="pp-bar" inert={pending}>
          <IconButton
            size="sm"
            aria-label={t.back}
            disabled={!data.back}
            onClick={() => data.back && go(data.back, data.error ? undefined : "back")}
          >
            <ArrowLeft size={16} />
          </IconButton>
          <IconButton
            size="sm"
            aria-label={t.forward}
            disabled={!data.forward}
            onClick={() => data.forward && go(data.forward, "forward")}
          >
            <ArrowRight size={16} />
          </IconButton>
          <IconButton
            size="sm"
            aria-label={t.up}
            disabled={!data.parent}
            onClick={() => data.parent && go(data.parent)}
          >
            <ArrowUp size={16} />
          </IconButton>
          <div className="pp-path">
            {editing ? (
              <>
                <input
                  ref={field}
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  aria-label={t.path}
                  autoComplete="off"
                  spellCheck={false}
                />
                <IconButton size="sm" aria-label={t.open} onClick={open}>
                  <ArrowRight size={15} />
                </IconButton>
                <IconButton size="sm" aria-label={t.cancel} onClick={reset}>
                  <X size={14} />
                </IconButton>
              </>
            ) : (
              <>
                <div className="pp-crumbs" ref={trail} title={current}>
                  {crumbs(current).map((part, index) => (
                    <span key={part.path} style={{ display: "contents" }}>
                      {index > 0 && <ChevronRight size={12} />}
                      <Button size="sm" title={part.path} onClick={() => go(part.path)}>
                        <span>{part.name}</span>
                      </Button>
                    </span>
                  ))}
                </div>
                <IconButton
                  size="sm"
                  aria-label={t.path}
                  title={`${t.path} · Ctrl+L`}
                  onClick={edit}
                >
                  <Pencil size={13} />
                </IconButton>
              </>
            )}
          </div>
          <div className="pp-search">
            <Search size={14} />
            <input
              ref={search}
              value={query.q}
              placeholder={t.search}
              aria-label={t.search}
              disabled={
                editing ||
                creating ||
                !location ||
                !!data.error ||
                (data.loading && query.path !== location)
              }
              onChange={(event) => refine(event.target.value)}
            />
            {query.q && (
              <IconButton size="sm" aria-label={t.clear} onClick={() => refine("")}>
                <X size={14} />
              </IconButton>
            )}
          </div>
        </div>
        <div className="pp-center" inert={pending}>
          <Places data={data} go={go} />
          <PickerList
            data={data}
            list={list}
            files={files}
            blocked={blocked}
            choose={choose}
            go={go}
            sort={(key) => refine(query.q, key)}
          />
        </div>
        {creating && (
          <div className="pp-new">
            <input
              ref={field}
              value={folder}
              maxLength={255}
              disabled={pending}
              aria-label={t.nameFolder}
              placeholder={t.nameFolder}
              onChange={(e) => setFolder(e.target.value)}
            />
            <Button variant="solid" loading={pending} disabled={!folder.trim()} onClick={create}>
              <span>{t.create}</span>
            </Button>
            <IconButton aria-label={t.cancel} disabled={pending} onClick={reset}>
              <X size={15} />
            </IconButton>
          </div>
        )}
        {problem && (
          <div className="pp-error" role="alert">
            {problem}
          </div>
        )}
        {files
          ? data.files.length > 0 && (
              <div className="pp-picked">
                {data.files.map((file, index) => (
                  <Button
                    variant="subtle"
                    size="sm"
                    disabled={pending}
                    title={file.path}
                    aria-label={`${t.remove} ${names[index] ?? file.name}`}
                    key={file.path}
                    onClick={() => {
                      setProblem("");
                      data.setFiles(data.files.filter((item) => item.path !== file.path));
                    }}
                  >
                    <span>{names[index] ?? file.name}</span>
                    <X size={13} />
                  </Button>
                ))}
              </div>
            )
          : target &&
            !editing && (
              <div className="pp-target" aria-live="polite">
                {target}
                {broad(target, data.page?.roots ?? []) && (
                  <div className="pp-warning">{t.broad}</div>
                )}
              </div>
            )}
        <div className="pp-actions">
          {files ? (
            <span>{t.note}</span>
          ) : (
            <Button disabled={blocked} onClick={() => setFolder("")}>
              <FolderPlus size={16} />
              <span>{t.newFolder}</span>
            </Button>
          )}
          <Button onClick={close}>
            <span>{t.cancel}</span>
          </Button>
          <Button
            loading={pending && !creating}
            variant="solid"
            disabled={!canConfirm}
            onClick={() => confirm()}
          >
            <span>
              {files
                ? `${t.attach}${data.files.length ? ` (${data.files.length})` : ""}`
                : data.child
                  ? t.chooseFolder
                  : t.choose}
            </span>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
