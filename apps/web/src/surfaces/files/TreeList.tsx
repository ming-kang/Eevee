import type { ProjectId, Workspace } from "@eevee/protocol";
import {
  Atom,
  Braces,
  ChevronDown,
  ChevronRight,
  File,
  FileDiff,
  FileImage,
  FileText,
  Folder,
  Hash,
} from "lucide-react";
import {
  type KeyboardEvent,
  type Ref,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { formatHash } from "../../route.ts";
import { navigate } from "../../router-store.ts";
import { MenuButton, type MenuItem } from "../../ui/index.ts";
import { fileActions } from "./file-actions.tsx";
import { useLabels } from "./labels.ts";
import { absolutePath, basename, type TreeRow } from "./tree-model.ts";

function FileIcon({ name }: { name: string }) {
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^(ts|js|mjs|cjs|mts|cts|py)$/.test(ext))
    return (
      <span className="ft-ext" aria-hidden="true">
        {ext.slice(-2).toUpperCase()}
      </span>
    );
  const Icon = /^(tsx|jsx)$/.test(ext)
    ? Atom
    : ext === "css"
      ? Hash
      : /^json/.test(ext)
        ? Braces
        : /^(txt|md|markdown|pdf)$/.test(ext)
          ? FileText
          : /^(svg|jpg|png|webp)$/.test(ext)
            ? FileImage
            : File;
  return (
    <Icon
      size={14}
      className={`ft-icon ft-${ext.match(/^[a-z]+$/)?.[0] ?? "file"}`}
      aria-hidden="true"
    />
  );
}
function SearchLocation({ row, root }: { row: TreeRow; root: Workspace }) {
  const prefix = row.label.slice(0, -row.path.length);
  const directory = row.path.slice(0, -row.name.length - 1);
  if (!directory)
    return (
      <span className="ft-detail">
        <span>{prefix.slice(0, -1) || basename(root.path)}</span>
      </span>
    );
  return (
    <span className="ft-detail">
      {prefix && <span>{prefix}</span>}
      <span dir="rtl">
        <bdi dir="ltr">{directory}</bdi>
      </span>
    </span>
  );
}
export function fileRoute(projectId: ProjectId, row: TreeRow, diff: boolean) {
  return {
    projectId,
    view: "file",
    ws: row.workspace,
    path: row.path,
    mode: diff || row.status === "D" ? "diff" : undefined,
  } as const;
}
export type TreeHandle = { show: (index: number, focus?: boolean) => void };
export function TreeList({
  ref,
  projectId,
  roots,
  rows,
  expanded,
  toggle,
  current,
  filtered,
  changedOnly,
  match,
  active,
  scopeKey,
  open,
}: {
  ref: Ref<TreeHandle>;
  projectId: ProjectId;
  roots: readonly Workspace[];
  rows: TreeRow[];
  expanded: ReadonlySet<string>;
  toggle: (row: TreeRow) => void;
  current?: string;
  filtered: boolean;
  changedOnly: boolean;
  match: number;
  active: boolean;
  scopeKey: string;
  open: (row: TreeRow) => void;
}) {
  const t = useLabels();
  const scroll = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<string>();
  const [windowed, setWindowed] = useState({ height: 800, top: 0, step: 28 });
  const { height, top } = windowed;
  const step = filtered ? 48 : windowed.step;
  const [pending, setPending] = useState<string>();
  const first = Math.min(Math.max(0, Math.floor(top / step) - 10), Math.max(0, rows.length - 1));
  const last = first + Math.ceil(height / step) + 20;
  useScrollMemory(`${scopeKey}/tree/${changedOnly}`, scroll, active && !filtered && !!rows.length);
  useLayoutEffect(() => {
    const list = scroll.current;
    if (!list || !active) return;
    const measure = () =>
      setWindowed({
        height: list.clientHeight,
        top: list.scrollTop,
        step: parseInt(getComputedStyle(list).getPropertyValue("--ft-step"), 10) || 28,
      });
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    return () => observer.disconnect();
  }, [active]);
  const show = (at: number, focus = false) => {
    const list = scroll.current,
      row = rows[at];
    if (!list || !row) return;
    const y = at * step;
    if (y < list.scrollTop) list.scrollTop = y;
    else if (y + step > list.scrollTop + list.clientHeight)
      list.scrollTop = y + step - list.clientHeight;
    setWindowed((old) => ({ ...old, top: list.scrollTop }));
    if (focus) {
      setFocused(row.id);
      setPending(row.id);
    }
  };
  useImperativeHandle(ref, () => ({ show }));
  useLayoutEffect(() => {
    if (!pending) return;
    scroll.current
      ?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(pending)}"]`)
      ?.focus({ preventScroll: true });
    setPending(undefined);
  }, [pending]);
  function keydown(event: KeyboardEvent, row: TreeRow, index: number) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "ArrowDown") show(index + 1, true);
    else if (event.key === "ArrowUp") show(index - 1, true);
    else if (event.key === "Home") show(0, true);
    else if (event.key === "End") show(rows.length - 1, true);
    else if (event.key === "ArrowRight" && row.directory) {
      if (!expanded.has(row.id)) toggle(row);
      else if (rows[index + 1]?.parent === row.id) show(index + 1, true);
    } else if (event.key === "ArrowLeft") {
      if (row.directory && expanded.has(row.id)) toggle(row);
      else
        show(
          rows.findIndex((other) => other.id === row.parent),
          true,
        );
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
      event.currentTarget.parentElement
        ?.querySelector<HTMLButtonElement>(".ft-row-actions")
        ?.click();
    else if (event.key === " ") (row.directory ? toggle : open)(row);
    else return;
    event.preventDefault();
  }
  const visible = rows.slice(first, last);
  const tabbable = [focused, current, visible[0]?.id].find(
    (id) => id && visible.some((row) => row.id === id),
  );
  return (
    <div
      className="ft-list"
      ref={scroll}
      onScroll={(event) => {
        const y = event.currentTarget.scrollTop;
        setWindowed((prev) => (Math.abs(y - prev.top) > 3 * step ? { ...prev, top: y } : prev));
      }}
    >
      <div
        role="tree"
        aria-label={t.files}
        style={{ height: rows.length * step, paddingTop: first * step }}
      >
        {visible.map((row, offset) => {
          const i = first + offset;
          const root = roots.find((root) => root.key === row.workspace);
          if (!root) return null;
          const isCurrent = current === row.id;
          const isOpen = expanded.has(row.id);
          const path = row.path ? absolutePath(root.path, row.path) : root.path;
          const title = row.status ? `${path} · ${t.git[row.status]}` : path;
          const actions: MenuItem[] = [];
          if (!row.directory && row.status !== "D")
            actions.push({
              label: t.open,
              icon: <FileText size={15} />,
              onSelect: () => navigate(fileRoute(projectId, row, false)),
            });
          if (row.status)
            actions.push({
              label: t.showDiff,
              icon: <FileDiff size={15} />,
              onSelect: () => navigate(fileRoute(projectId, row, true)),
            });
          actions.push(...fileActions(t, projectId, root, row, row.directory, row.status === "D"));
          const props = {
            title,
            "data-row-id": row.id,
            role: "treeitem",
            "aria-selected": isCurrent,
            "aria-level": row.depth + 1,
            tabIndex: row.id === tabbable ? 0 : -1,
            onKeyDown: (event: KeyboardEvent) => keydown(event, row, i),
            onFocus: () => setFocused(row.id),
            style: {
              paddingInlineStart: filtered
                ? 7
                : `calc(${row.directory ? 4 : 21}px + min(${row.depth} * var(--ft-indent), 34%))`,
            },
            className: "ft-node",
          };
          const Chevron = isOpen ? ChevronDown : ChevronRight;
          return (
            <div
              className="ft-row"
              key={row.id}
              style={{ height: step }}
              data-active={isCurrent || undefined}
              data-match={(filtered && i === match) || undefined}
              role="none"
              onContextMenu={(event) => {
                event.preventDefault();
                event.currentTarget.querySelector<HTMLButtonElement>(".ft-row-actions")?.click();
              }}
            >
              {row.directory ? (
                <button {...props} type="button" aria-expanded={isOpen} onClick={() => toggle(row)}>
                  <Chevron size={13} />
                  <Folder size={15} />
                  <span className="ft-name">{row.name}</span>
                </button>
              ) : (
                <a
                  {...props}
                  href={formatHash(fileRoute(projectId, row, changedOnly))}
                  aria-current={isCurrent ? "page" : undefined}
                  onClick={(event) => {
                    if (
                      event.metaKey ||
                      event.ctrlKey ||
                      event.altKey ||
                      event.shiftKey ||
                      event.button !== 0
                    )
                      return;
                    event.preventDefault();
                    open(row);
                  }}
                >
                  <FileIcon name={row.name} />
                  <span className="ft-file">
                    <span className="ft-name">{row.name}</span>
                    {filtered && <SearchLocation row={row} root={root} />}
                  </span>
                  {row.status && (
                    <span className="ft-git" data-code={row.status} title={t.git[row.status]}>
                      {row.status}
                    </span>
                  )}
                </a>
              )}
              <MenuButton
                label={`${t.fileMenu} · ${row.label}`}
                size="sm"
                tabIndex={props.tabIndex}
                className="ft-row-actions"
                items={actions}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
