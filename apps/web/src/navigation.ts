import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isPinnedToBottom } from "./conversation-scroll.ts";
import { overlays } from "./escape-stack.ts";
import { createNavigation, type ReadingEntry } from "./navigation-core.ts";
import { placeAnchor, type ReadingAnchor, readingAnchor } from "./transcript-position.ts";

type ReadingFrame = { readonly chatClosed: boolean };

export const navigation = createNavigation<ReadingFrame>(
  {
    get state() {
      return history.state;
    },
    get hash() {
      return location.hash;
    },
    push: (state, hash) => history.pushState(state, "", hash || location.pathname),
    replace: (state, hash) => history.replaceState(state, "", hash || location.pathname),
    go(delta, stranded) {
      const timer = setTimeout(stranded, 1000);
      window.addEventListener("popstate", () => clearTimeout(timer), { once: true });
      history.go(delta);
    },
    later: (run) => void setTimeout(run),
    listen: (moved) => window.addEventListener("popstate", moved),
  },
  overlays,
);

export const useVisit = () => useSyncExternalStore(navigation.subscribe, () => navigation.current);

type FocusSpot = { readonly index: number; readonly label: string };

type ScrollMemory = "position" | "transcript" | "none";

type ReadingSpot = {
  readonly top?: number;
  readonly anchor?: ReadingAnchor;
  readonly focus?: FocusSpot;
};

type Reader = { readonly key: string; readonly node: HTMLElement; readonly scroll: ScrollMemory };

type ReadingScope = {
  readonly entry: ReadingEntry<ReadingFrame>;
  readonly readers: Set<Reader>;
};

const ReadingContext = createContext<ReadingScope | undefined>(undefined);
export const ReadingProvider = ReadingContext.Provider;

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
const RESTORE_FRAMES = 120;

function focusables(node: HTMLElement) {
  return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE));
}

function labelOf(element: Element) {
  return element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
}

function findFocus(node: HTMLElement, spot: FocusSpot) {
  let best: HTMLElement | undefined;
  let distance = Number.POSITIVE_INFINITY;
  focusables(node).forEach((element, index) => {
    if (labelOf(element) !== spot.label || Math.abs(index - spot.index) >= distance) return;
    best = element;
    distance = Math.abs(index - spot.index);
  });
  return best;
}

function scrollSpot(node: HTMLElement, scroll: ScrollMemory): Omit<ReadingSpot, "focus"> {
  if (scroll === "none") return {};
  if (scroll === "position") return { top: node.scrollTop };
  const anchor = isPinnedToBottom(node) ? undefined : readingAnchor(node);
  return anchor ? { anchor } : { top: Number.POSITIVE_INFINITY };
}

function focusedElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function capture(entry: ReadingEntry<ReadingFrame>, readers: Iterable<Reader>) {
  const active = focusedElement();
  entry.focus = active instanceof HTMLElement && active !== document.body ? active : undefined;
  for (const { key, node, scroll } of readers) {
    if (!node.isConnected || !node.clientHeight) continue;
    const index = active instanceof HTMLElement ? focusables(node).indexOf(active) : -1;
    entry.views.set(`reading:${key}`, {
      ...scrollSpot(node, scroll),
      ...(index >= 0 && active && { focus: { index, label: labelOf(active) } }),
    } satisfies ReadingSpot);
  }
}

export function useReading(frame: ReadingFrame) {
  const { entry } = useVisit();
  const latest = useRef(frame);
  useLayoutEffect(() => {
    latest.current = frame;
  }, [frame]);
  const [readers] = useState(() => new Set<Reader>());
  useLayoutEffect(
    () =>
      navigation.onLeave((leaving) => {
        leaving.frame = latest.current;
        capture(leaving, readers);
      }),
    [readers],
  );
  const scope = useMemo<ReadingScope>(() => ({ entry, readers }), [entry, readers]);
  useReturnFocus(scope);
  return scope;
}

export function useViewState<T>(key: string, initial: T): [T, (next: T) => void] {
  const scope = useContext(ReadingContext);
  const views = scope?.entry.views;
  const read = useCallback(
    (from: Map<string, unknown> | undefined) => (from?.has(key) ? (from.get(key) as T) : initial),
    [key, initial],
  );
  const [state, setState] = useState(() => ({ views, value: read(views) }));
  const value = state.views === views ? state.value : read(views);
  const set = useCallback(
    (next: T) => {
      views?.set(key, next);
      setState({ views, value: next });
    },
    [views, key],
  );
  return [value, set];
}

export function useReadingMemory<T extends HTMLElement>(
  key: string,
  scroll: ScrollMemory = "position",
  { restoreScroll = true }: { restoreScroll?: boolean } = {},
) {
  const scope = useContext(ReadingContext);
  const [node, setNode] = useState<T | null>(null);
  useEffect(() => {
    if (!node || !scope) return;
    const reader = { key, node, scroll };
    scope.readers.add(reader);
    return () => {
      scope.readers.delete(reader);
    };
  }, [node, scope, key, scroll]);
  useEffect(() => {
    if (!node || !scope?.entry.returning) return;
    const { entry } = scope;
    const spot = entry.views.get(`reading:${key}`) as ReadingSpot | undefined;
    if (!spot) return;
    entry.views.delete(`reading:${key}`);
    const ownsFocus = !entry.focus?.isConnected;
    let frames = 0;
    let request = 0;
    let stopped = false;
    const stop = () => {
      stopped = true;
    };
    const scrolled = () => {
      if (!restoreScroll) return true;
      const { top, anchor } = spot;
      if (anchor) return node.clientHeight > 0 && placeAnchor(node, anchor);
      if (top === undefined || Math.abs(node.scrollTop - top) <= 1) return true;
      if (!node.clientHeight) return false;
      const end = node.scrollHeight - node.clientHeight;
      if (Number.isFinite(top) && end < top) return false;
      node.scrollTop = Math.min(top, end);
      return true;
    };
    const focused = () => {
      if (!ownsFocus || spot.focus === undefined) return true;
      const target = findFocus(node, spot.focus);
      if (!target) return false;
      if (target !== document.activeElement) target.focus({ preventScroll: true });
      return true;
    };
    const restore = () => {
      if (stopped) return;
      const done = scrolled();
      if ((focused() && done) || ++frames > RESTORE_FRAMES) return;
      request = requestAnimationFrame(restore);
    };
    node.addEventListener("wheel", stop, { passive: true });
    node.addEventListener("touchstart", stop, { passive: true });
    node.addEventListener("keydown", stop);
    request = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(request);
      node.removeEventListener("wheel", stop);
      node.removeEventListener("touchstart", stop);
      node.removeEventListener("keydown", stop);
    };
  }, [node, scope, key, restoreScroll]);
  return setNode;
}

function redrawn(element: HTMLElement) {
  if (element.isConnected) return element;
  if (!(element instanceof HTMLAnchorElement)) return;
  return Array.from(document.querySelectorAll<HTMLAnchorElement>("a[data-place-link]")).find(
    ({ href }) => href === element.href,
  );
}

function useReturnFocus(scope: ReadingScope) {
  useEffect(() => {
    const { entry } = scope;
    if (!entry.returning) return;
    const target = entry.focus;
    entry.focus = undefined;
    if (!(target instanceof HTMLElement)) return;
    requestAnimationFrame(() => redrawn(target)?.focus({ preventScroll: true }));
  }, [scope]);
}
