import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import type { useAgent } from "../../store/agent-store.ts";
import { entryTop, tailIdentity, targetRow } from "./locations.ts";
import { type ChatRow, type Gap, needsDialogue } from "./timeline.ts";

type RowPosition = { key: string; inset: number };
type Anchor = RowPosition & { entryId: number; top: number; next?: RowPosition };
type Reading = { pinned: boolean; anchor?: Anchor; tail?: string; height: number };
type Position = { id: number; restore?: Anchor };
type Locator = { id: number; pending: boolean; error?: unknown };
const memory = new Map<string, Reading>();

function nearEnd(node: HTMLElement) {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
}

function readAnchor(node: HTMLElement) {
  const rows = node.querySelector(".ct-rows")?.children;
  if (!rows?.length) return;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const row = rows[mid] as HTMLElement;
    if (row.offsetTop + row.offsetHeight <= node.scrollTop) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < rows.length; i++) {
    const row = rows[i] as HTMLElement;
    const entryId = Number(row.dataset.entryId);
    if (!entryId || !row.dataset.key) continue;
    const next = rows[i + 1] as HTMLElement | undefined;
    return {
      key: row.dataset.key,
      entryId,
      inset: row.offsetTop - node.scrollTop,
      top: node.scrollTop,
      next: next?.dataset.key
        ? { key: next.dataset.key, inset: next.offsetTop - node.scrollTop }
        : undefined,
    };
  }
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
  const top = row.offsetTop - (neighbor && anchor.next ? anchor.next.inset : anchor.inset);
  if (Math.abs(node.scrollTop - top) > 0.5) node.scrollTop = top;
  return true;
}

function record(node: HTMLElement, view: Reading) {
  view.height = node.scrollHeight;
  view.anchor = view.pinned ? undefined : readAnchor(node);
}

export function useReading(
  key: string,
  agent: ReturnType<typeof useAgent>,
  rows: readonly ChatRow[],
  link?: number,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const state = useRef<Reading>({ pinned: true, height: 0 });
  const pending = useRef<AbortController>(undefined);
  const [locator, setLocator] = useState<Locator>();
  const [position, setPosition] = useState<Position>();
  const [unread, setUnread] = useState(false);
  const [resume, setResume] = useState<Reading>();
  const handled = useRef<Position>(undefined);
  const prepend = useRef(false);
  const seedPages = useRef(2);
  const { loadAround, loadingOlder, loadOlder, historyError, error } = agent;
  const ready = !!rows.length;
  const tail = tailIdentity(rows.at(-1));
  useScrollMemory(key, scrollRef, ready, "end");

  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = undefined;
    setLocator(undefined);
  }, []);

  const jumpToEntry = useCallback(
    (id: number, restore?: Anchor) => {
      const node = scrollRef.current;
      if (!node) return;
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      const before = { ...state.current };
      setLocator({ id, pending: true });
      void loadAround(id, signal)
        .then((found) => {
          if (signal.aborted) return;
          pending.current = undefined;
          if (!found) return setLocator({ id, pending: false });
          if (!restore) setResume((old) => old ?? before);
          setLocator(undefined);
          setPosition({ id, restore });
        })
        .catch((error) => {
          if (!signal.aborted) setLocator({ id, pending: false, error });
        });
    },
    [loadAround],
  );

  useEffect(() => {
    if (!ready || !seedPages.current) return;
    if (link || historyError || error || !state.current.pinned || !needsDialogue(rows)) {
      seedPages.current = 0;
      return;
    }
    if (loadingOlder) return;
    seedPages.current--;
    void loadOlder();
  }, [ready, link, historyError, error, rows, loadingOlder, loadOlder]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!ready || !node) return;
    const saved = memory.get(key);
    function stopSeeding() {
      seedPages.current = 0;
    }
    if (saved) stopSeeding();
    const interaction = new AbortController();
    for (const type of ["pointerdown", "keydown", "wheel"])
      node.parentElement?.addEventListener(type, stopSeeding, {
        passive: true,
        signal: interaction.signal,
      });
    const view = state.current;
    view.pinned = saved?.pinned ?? nearEnd(node);
    view.tail = saved?.tail;
    if (view.pinned) node.scrollTop = node.scrollHeight;
    else if (saved?.anchor && !restoreAnchor(node, saved.anchor))
      jumpToEntry(saved.anchor.entryId, saved.anchor);
    record(node, view);
    function scrolled() {
      if (!node?.clientHeight) return;
      view.pinned = nearEnd(node);
      if (!view.pinned) stopSeeding();
      if (view.pinned) setUnread(false);
      record(node, view);
    }
    function toggle(event: MouseEvent) {
      if (
        node &&
        event.target instanceof Element &&
        event.target.closest("[aria-expanded],summary")
      ) {
        view.pinned = false;
        record(node, view);
      }
    }
    const observer = new ResizeObserver(() => {
      if (!node.clientHeight) return;
      if (view.pinned) node.scrollTop = node.scrollHeight;
      else if (view.anchor) restoreAnchor(node, view.anchor);
      record(node, view);
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("scroll", scrolled, { passive: true });
    node.addEventListener("click", toggle, true);
    function save() {
      memory.delete(key);
      memory.set(key, { ...view });
      const oldest = memory.keys().next().value;
      if (oldest && memory.size > 24) memory.delete(oldest);
    }
    return () => {
      pending.current?.abort();
      interaction.abort();
      observer.disconnect();
      node.removeEventListener("scroll", scrolled);
      node.removeEventListener("click", toggle, true);
      save();
    };
  }, [ready, key, jumpToEntry]);

  useLayoutEffect(() => {
    if (!ready || !link) return;
    jumpToEntry(link);
    return cancel;
  }, [ready, link, jumpToEntry, cancel]);

  const focus = position ? targetRow(rows, position.id) : undefined;
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !ready) return;
    const view = state.current;
    const changed = view.tail !== undefined && view.tail !== tail;
    view.tail = tail;
    if (position && position !== handled.current) {
      handled.current = position;
      const row = focus && findRow(node, focus.key);
      if (!row) return setLocator({ id: position.id, pending: false });
      if (position.restore) restoreAnchor(node, position.restore);
      else {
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
      view.pinned = nearEnd(node);
    } else if (prepend.current && !loadingOlder) {
      prepend.current = false;
      if (!view.anchor || !restoreAnchor(node, view.anchor))
        node.scrollTop += node.scrollHeight - view.height;
      view.pinned = nearEnd(node);
    } else if (view.pinned) {
      node.scrollTop = node.scrollHeight;
    } else {
      if (view.anchor) restoreAnchor(node, view.anchor);
      if (changed) setUnread(true);
    }
    record(node, view);
  }, [ready, focus, position, tail, loadingOlder]);

  function load(gap?: Gap) {
    const node = scrollRef.current;
    if (loadingOlder || !node) return;
    prepend.current = true;
    state.current.pinned = false;
    record(node, state.current);
    void (gap ? agent.fillGap(gap) : agent.loadOlder());
  }

  function latest() {
    const node = scrollRef.current;
    if (!node) return;
    cancel();
    state.current.pinned = true;
    record(node, state.current);
    setUnread(false);
    node.scrollTo({
      top: node.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  }

  function back() {
    const node = scrollRef.current;
    if (!node || !resume) return;
    setResume(undefined);
    setPosition(undefined);
    if (resume.pinned || !resume.anchor) return latest();
    cancel();
    if (!restoreAnchor(node, resume.anchor)) node.scrollTop = resume.anchor.top;
    state.current.pinned = nearEnd(node);
    record(node, state.current);
  }

  return {
    scrollRef,
    load,
    latest,
    unread,
    resume,
    back,
    jumpToEntry,
    locator,
    cancel,
    focus,
    reveal: position?.restore ? undefined : position?.id,
  };
}
