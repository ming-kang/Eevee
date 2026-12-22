import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createReadingHistory,
  type Place,
  type PlacePatch,
  type ReadingEntry,
  type Visit,
} from "./navigation-core.ts";

export {
  type InspectorTab,
  type MobileView,
  mobileView,
  type Place,
  showsDocuments,
} from "./navigation-core.ts";

type FocusSpot = { readonly index: number; readonly label: string };

type ReadingSpot = { readonly top: number; readonly focus?: FocusSpot };

type Reader = { readonly key: string; readonly node: HTMLElement; readonly scroll: boolean };

type ReadingScope = {
  readonly entry: ReadingEntry<unknown>;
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

function capture<Frame>(leaving: ReadingEntry<Frame>, readers: Iterable<Reader>, frame: Frame) {
  const active = document.activeElement;
  leaving.frame = frame;
  leaving.focus = active instanceof HTMLElement && active !== document.body ? active : undefined;
  for (const { key, node, scroll } of readers) {
    if (!node.isConnected || !node.clientHeight) continue;
    const index = active instanceof HTMLElement ? focusables(node).indexOf(active) : -1;
    leaving.views.set(`reading:${key}`, {
      top: scroll ? node.scrollTop : -1,
      ...(index >= 0 && active && { focus: { index, label: labelOf(active) } }),
    } satisfies ReadingSpot);
  }
}

export function useNavigation<Frame>(initial: Place, frame: () => Frame) {
  const [history] = useState(() => createReadingHistory<Frame>(initial));
  const [current, setCurrent] = useState<Visit<Frame>>(history.current);
  const readers = useRef(new Set<Reader>());
  const frameOf = useRef(frame);
  frameOf.current = frame;

  const update = useCallback((patch: PlacePatch) => setCurrent(history.update(patch)), [history]);
  const go = useCallback(
    (place: Partial<Place>, mode: "push" | "reset" = "push") =>
      setCurrent(
        history.go(place, mode, (entry) => capture(entry, readers.current, frameOf.current())),
      ),
    [history],
  );
  const back = useCallback(() => {
    const previous = history.back();
    if (previous) setCurrent(previous);
    return previous?.entry;
  }, [history]);
  const latest = useCallback(() => history.current.place, [history]);

  const scope = useMemo<ReadingScope>(
    () => ({ entry: current.entry as ReadingEntry<unknown>, readers: readers.current }),
    [current.entry],
  );

  return {
    place: current.place,
    canGoBack: history.canGoBack,
    scope,
    latest,
    update,
    go,
    back,
    pending: history.pending,
  };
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
  options: { readonly scroll?: boolean } = {},
) {
  const scope = useContext(ReadingContext);
  const scroll = options.scroll ?? true;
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
      if (spot.top < 0 || Math.abs(node.scrollTop - spot.top) <= 1) return true;
      if (!node.clientHeight || node.scrollHeight - node.clientHeight < spot.top) return false;
      node.scrollTop = spot.top;
      return Math.abs(node.scrollTop - spot.top) <= 1;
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
  }, [node, scope, key]);
  return setNode;
}

export function useReturnFocus(scope: ReadingScope) {
  useEffect(() => {
    const { entry } = scope;
    if (!entry.returning) return;
    const target = entry.focus;
    entry.focus = undefined;
    if (target instanceof HTMLElement && target.isConnected)
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
  }, [scope]);
}
