import type { ProjectId, Workspace } from "@eevee/protocol";
import { CornerLeftUp, FolderOpen } from "lucide-react";
import {
  type KeyboardEvent,
  type Ref,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useLabels } from "./labels.ts";
import { TreeItem } from "./TreeItem.tsx";
import { absolutePath, type TreeRow } from "./tree-model.ts";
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
  const indices = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows]);
  const pageFocus = useRef<{ id: string; index: number } | null>(null);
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
  const show = useCallback(
    (at: number, focus = false) => {
      const list = scroll.current,
        row = rows[at];
      if (!list || !row) return;
      const y = at * step;
      if (y < list.scrollTop + step) list.scrollTop = Math.max(0, y - step);
      else if (y + step > list.scrollTop + list.clientHeight)
        list.scrollTop = y + step - list.clientHeight;
      setWindowed((old) => ({ ...old, top: list.scrollTop }));
      if (focus) {
        setFocused(row.id);
        setPending(row.id);
      }
    },
    [rows, step],
  );
  useImperativeHandle(ref, () => ({ show }));
  useLayoutEffect(() => {
    if (!pending) return;
    scroll.current
      ?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(pending)}"]`)
      ?.focus({ preventScroll: true });
    setPending(undefined);
  }, [pending]);
  useLayoutEffect(() => {
    const page = pageFocus.current;
    if (!page || rows[page.index]?.id === page.id) return;
    pageFocus.current = null;
    if (
      document.activeElement === document.body ||
      scroll.current?.contains(document.activeElement)
    )
      show(Math.min(page.index, rows.length - 1), true);
  }, [rows, show]);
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
      else show(indices.get(row.parent ?? "") ?? -1, true);
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
      event.currentTarget.parentElement
        ?.querySelector<HTMLButtonElement>(".ft-row-actions")
        ?.click();
    else if (event.key === " " && !row.notice) (row.directory ? toggle : open)(row);
    else return;
    event.preventDefault();
  }
  const edge = Math.floor(top / step);
  const parentAt = indices.get(rows[edge]?.parent ?? "") ?? -1;
  const parent = rows[parentAt];
  const root = roots.find((root) => root.key === parent?.workspace);
  const pin =
    !filtered &&
    height >= step * 4 &&
    parent &&
    root &&
    parentAt < edge &&
    (rows[edge + 1]?.depth ?? 0) > parent.depth;
  const focusedAt = indices.get(focused ?? "") ?? -1;
  const visible = rows.slice(first, last);
  const tabbable = [focused, current, rows[Math.ceil(top / step)]?.id, visible[0]?.id].find(
    (id) => id && visible.some((row) => row.id === id),
  );
  return (
    <div
      className="ft-list"
      ref={scroll}
      onScroll={(event) => {
        const y = event.currentTarget.scrollTop;
        setWindowed((prev) =>
          Math.floor(y / step) !== Math.floor(prev.top / step) ? { ...prev, top: y } : prev,
        );
      }}
    >
      {pin && (
        <div
          className="ft-sticky"
          data-cover={(focusedAt >= edge && focusedAt <= edge + 1) || undefined}
        >
          <button
            type="button"
            tabIndex={-1}
            style={{ height: step }}
            title={parent.path ? absolutePath(root.path, parent.path) : root.path}
            aria-label={`${t.backToFolder} · ${parent.label}`}
            onClick={() => show(parentAt, true)}
          >
            <FolderOpen size={14} />
            <span className="ft-name" dir="rtl">
              <bdi dir="ltr">{parent.label}</bdi>
            </span>
            <CornerLeftUp size={14} />
          </button>
        </div>
      )}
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
          return (
            <TreeItem
              key={row.id}
              row={row}
              projectId={projectId}
              root={root}
              filtered={filtered}
              match={filtered && i === match}
              isCurrent={isCurrent}
              isOpen={isOpen}
              changedOnly={changedOnly}
              step={step}
              toggle={toggle}
              open={open}
              tabIndex={row.id === tabbable ? 0 : -1}
              onFocus={() => {
                setFocused(row.id);
                pageFocus.current = row.notice ? { id: row.id, index: i } : null;
              }}
              onKeyDown={(event) => keydown(event, row, i)}
            />
          );
        })}
      </div>
    </div>
  );
}
