import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { useAgent } from "../../store/agent-store.ts";
import { fontLine } from "./font-line.ts";
import { entryTop, targetRow } from "./locations.ts";
import { type ChatRow, needsDialogue } from "./timeline.ts";
import { usePaging } from "./use-paging.ts";

type RowPosition = { key: string; inset: number };
type Anchor = RowPosition & {
  entryId: number;
  located?: boolean;
  next?: RowPosition;
  block?: { index: number; inset: number };
};
type Reading = { pinned: boolean; anchor?: Anchor; top?: number };
type Position = { id: number; restore?: Anchor };
type Locator = { id: number; pending: boolean; error?: unknown };
const memory = new Map<string, Reading>();

function nearEnd(node: HTMLElement) {
  return node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
}

function firstVisible(rows: HTMLCollection, top: number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const row = rows[mid];
    if (row && row.getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  return low;
}

function visibleBlock(row: HTMLElement, top: number) {
  if (row.dataset.kind !== "assistant" || row.getBoundingClientRect().top >= top) return;
  const blocks = row.querySelector(".md-view")?.children;
  if (!blocks?.length) return;
  const index = firstVisible(blocks, top);
  const block = blocks[index];
  if (block) return { index, inset: block.getBoundingClientRect().top - top };
}

function readWindow(node: HTMLElement): { anchor?: Anchor; visible: number[] } {
  const rows = node.querySelector(".ct-rows")?.children;
  const visible: number[] = [];
  if (!rows?.length) return { visible };
  const top = node.getBoundingClientRect().top;
  let first: Anchor | undefined;
  let stable: Anchor | undefined;
  let last: number | undefined;
  for (let i = firstVisible(rows, top); i < rows.length; i++) {
    const row = rows[i] as HTMLElement;
    const inset = row.offsetTop - node.scrollTop;
    if (inset >= node.clientHeight) break;
    const entryId = Number(row.dataset.entryId);
    if (!entryId || !row.dataset.key || !row.offsetHeight) continue;
    const collapsed = row.dataset.kind === "process" && !row.querySelector("[aria-expanded=true]");
    last = Number(row.dataset.through) || entryId;
    if (!first || !collapsed) visible.push(entryId);
    if (!collapsed && last !== entryId) visible.push(last);
    if (stable && (!node.dataset.tail || stable.inset >= 0 || inset < 0 || collapsed)) continue;
    const next = rows[i + 1] as HTMLElement | undefined;
    const anchor = {
      key: row.dataset.key,
      entryId,
      block: visibleBlock(row, top),
      inset,
      next: next?.dataset.key
        ? { key: next.dataset.key, inset: next.offsetTop - node.scrollTop }
        : undefined,
    };
    first ??= anchor;
    if (!collapsed) stable = anchor;
  }
  if (last !== undefined && visible.at(-1) !== last) visible.push(last);
  return { anchor: stable ?? first, visible: stable ? visible : [] };
}

function findRow(node: HTMLElement, key: string) {
  return node.querySelector<HTMLElement>(`.ct-row[data-key="${CSS.escape(key)}"]`);
}

function restoreAnchor(node: HTMLElement, anchor: Anchor) {
  const exact = findRow(node, anchor.key);
  const neighbor = !exact && anchor.next && findRow(node, anchor.next.key);
  const row =
    exact ||
    neighbor ||
    node.querySelector<HTMLElement>(`.ct-row[data-entry-id="${anchor.entryId}"]`);
  if (!row) return false;
  const block = anchor.block && exact?.querySelector(".md-view")?.children[anchor.block.index];
  const top =
    block && anchor.block
      ? node.scrollTop +
        block.getBoundingClientRect().top -
        node.getBoundingClientRect().top -
        anchor.block.inset
      : row.offsetTop - (neighbor && anchor.next ? anchor.next.inset : anchor.inset);
  if (Math.abs(node.scrollTop - top) > 0.5) node.scrollTop = top;
  return true;
}

function savedAnchor(key: string): Anchor | undefined {
  const saved = memory.get(key);
  if (saved) return saved.anchor;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      Number.isSafeInteger(value?.entryId) &&
      typeof value.key === "string" &&
      Number.isFinite(value.inset)
    )
      return value;
  } catch {}
}

export function useReading(
  key: string,
  agent: ReturnType<typeof useAgent>,
  rows: readonly ChatRow[],
  link?: number,
  missingReports?: ReadonlySet<number>,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const state = useRef<Reading>({ pinned: true });
  const pending = useRef<AbortController>(undefined);
  const [locator, setLocator] = useState<Locator>();
  const [position, setPosition] = useState<Position>();
  const [away, setAway] = useState(false);
  const handled = useRef<Position>(undefined);
  const { loadAround, setAnchor } = agent;
  const ready = !!rows.length && agent.subscribed;
  const initialLink = useRef(link);
  const waiting = position && position !== handled.current && missingReports?.has(position.id);
  const { stop, hold, moved, frontier, ...paging } = usePaging(
    scrollRef,
    agent,
    !ready || !!locator?.pending || !!waiting,
    !link && needsDialogue(rows),
    () => state.current.anchor,
    () => {
      state.current.pinned = false;
      const node = scrollRef.current;
      if (node)
        state.current.anchor =
          node.scrollHeight <= node.clientHeight + 1 ? undefined : readWindow(node).anchor;
    },
  );
  const record = useCallback(
    (node: HTMLElement) => {
      const view = state.current;
      view.top = node.scrollTop;
      const frame = readWindow(node);
      if (view.pinned) view.anchor = undefined;
      else if (!view.anchor?.located) view.anchor = frame.anchor;
      if (node.scrollHeight > node.clientHeight + 1 || view.anchor?.located)
        frontier.current = undefined;
      const tail = Number(node.dataset.tail);
      if (view.pinned && tail && frame.visible.at(-1) !== tail) frame.visible.push(tail);
      setAnchor(frontier.current ?? view.anchor?.entryId, frame.visible);
      setAway(
        !view.pinned &&
          (!!view.anchor?.located || !nearEnd(node) || frontier.current !== undefined),
      );
    },
    [setAnchor, frontier],
  );

  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = undefined;
    setLocator(undefined);
    setPosition((current) => (current === handled.current ? current : undefined));
  }, []);

  const jumpToEntry = useCallback(
    (id: number, restore?: Anchor) => {
      const node = scrollRef.current;
      if (!node) return;
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      stop();
      setPosition(undefined);
      setLocator({ id, pending: true });
      void loadAround(id, signal)
        .then((found) => {
          if (signal.aborted) return;
          pending.current = undefined;
          if (!found) return setLocator({ id, pending: false });
          setLocator(undefined);
          setPosition({ id, restore });
        })
        .catch((error) => {
          if (!signal.aborted) setLocator({ id, pending: false, error });
        });
    },
    [loadAround, stop],
  );

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!ready || !node) return;
    const anchor = initialLink.current ? undefined : savedAnchor(key);
    const view = state.current;
    view.pinned = !anchor;
    view.anchor = anchor;
    if (!anchor) node.scrollTop = node.scrollHeight;
    else if (anchor.located || !restoreAnchor(node, anchor)) jumpToEntry(anchor.entryId, anchor);
    record(node);
    let line: ReturnType<typeof fontLine>;
    function scrolled() {
      if (!node?.clientHeight || view.top === node.scrollTop) return;
      moved();
      line = undefined;
      view.anchor = undefined;
      view.pinned = nearEnd(node);
      record(node);
      const current = state.current.anchor;
      if (!current?.block || current.block.inset >= 0) return;
      const restore = fontLine(node);
      if (restore)
        line = () => view.anchor?.key === current.key && !view.anchor.located && restore();
    }
    function toggle(event: MouseEvent) {
      if (
        node &&
        event.target instanceof Element &&
        event.target.closest("[aria-expanded],summary")
      ) {
        hold();
        line = undefined;
        view.pinned = false;
        record(node);
        const row = event.target.closest(".cg-group-head")?.closest<HTMLElement>(".ct-row");
        if (row?.dataset.key && row.dataset.entryId)
          view.anchor = {
            key: row.dataset.key,
            entryId: Number(row.dataset.entryId),
            inset: row.offsetTop - node.scrollTop,
          };
      }
    }
    const fonts = node.ownerDocument.fonts;
    const loaded = () => {
      if (node.clientHeight && node.scrollTop === view.top && line?.()) record(node);
      line = undefined;
    };
    fonts.addEventListener("loadingdone", loaded);
    const observer = new ResizeObserver(() => {
      if (!node.clientHeight) return;
      if (line && node.scrollTop !== view.top) return scrolled();
      if (view.pinned) node.scrollTop = node.scrollHeight;
      else if (view.anchor && !line?.()) restoreAnchor(node, view.anchor);
      record(node);
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("scroll", scrolled, { passive: true });
    node.addEventListener("pointerdown", toggle, true);
    node.addEventListener("click", toggle, true);
    function save() {
      try {
        if (view.anchor) sessionStorage.setItem(key, JSON.stringify(view.anchor));
        else sessionStorage.removeItem(key);
      } catch {}
      memory.delete(key);
      memory.set(key, { ...view });
      const oldest = memory.keys().next().value;
      if (oldest && memory.size > 24) memory.delete(oldest);
    }
    window.addEventListener("pagehide", save);
    return () => {
      pending.current?.abort();
      window.removeEventListener("pagehide", save);
      observer.disconnect();
      fonts.removeEventListener("loadingdone", loaded);
      node.removeEventListener("scroll", scrolled);
      node.removeEventListener("pointerdown", toggle, true);
      node.removeEventListener("click", toggle, true);
      save();
    };
  }, [ready, key, jumpToEntry, record, hold, moved]);

  useLayoutEffect(() => {
    if (!ready || !link) return;
    jumpToEntry(link);
    const request = pending.current;
    return () => {
      if (!pending.current || pending.current === request) cancel();
    };
  }, [ready, link, jumpToEntry, cancel]);

  const focus = position && !waiting ? targetRow(rows, position.id) : undefined;
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !rows.length || waiting) return;
    const view = state.current;
    if (position && position !== handled.current) {
      handled.current = position;
      const row = focus && findRow(node, focus.key);
      if (!row) return setLocator({ id: position.id, pending: false });
      if (position.restore) {
        if (!restoreAnchor(node, position.restore))
          node.scrollTop = row.offsetTop - position.restore.inset;
      } else {
        const target =
          row.querySelector<HTMLElement>(
            `[data-entry-id="${position.id}"],[data-result-id="${position.id}"]`,
          ) ?? row;
        const offset =
          target.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
        node.scrollTop = entryTop(offset, node.clientHeight);
        if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
          target.animate(
            [{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "transparent" }],
            { duration: 1800, easing: "ease-in" },
          );
      }
      view.pinned = false;
      view.anchor = position.restore ?? {
        entryId: position.id,
        key: focus.key,
        inset: row.offsetTop - node.scrollTop,
        located: true,
      };
    } else if (view.pinned) {
      node.scrollTop = node.scrollHeight;
    } else if (view.anchor && !restoreAnchor(node, view.anchor)) {
      const group = targetRow(rows, view.anchor.entryId);
      const row = group && findRow(node, group.key);
      if (row && group) {
        node.scrollTop = row.offsetTop - view.anchor.inset;
        view.anchor.key = group.key;
      }
    }
    record(node);
  }, [focus, position, rows, record, waiting]);

  function latest() {
    const node = scrollRef.current;
    if (!node) return;
    cancel();
    stop();
    setPosition(undefined);
    state.current.pinned = true;
    node.scrollTop = node.scrollHeight;
    record(node);
  }

  return {
    scrollRef,
    paging,
    latest,
    away,
    jumpToEntry,
    locator: waiting ? { id: position.id, pending: true, error: undefined } : locator,
    cancel,
    focus,
    reveal: position?.restore && !position.restore.located ? undefined : position?.id,
  };
}
