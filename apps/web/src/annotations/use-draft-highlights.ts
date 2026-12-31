import type { Annotation, ProjectId } from "@eevee/protocol";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { quoteKey } from "../composer/back-layer-model.ts";
import { draftStore } from "../composer/draft-store.ts";
import { getRoute, subscribeRoute } from "../router-store.ts";
import { createHighlightRegistry, findDomDraftRange, type HighlightEntry } from "./highlights.ts";
import { createRangeCache } from "./range-cache.ts";
import { editable, selection } from "./use-selection.ts";

function sameDomRange(a: Range, b: Range) {
  try {
    return (
      a.startContainer === b.startContainer &&
      a.startOffset === b.startOffset &&
      a.endContainer === b.endContainer &&
      a.endOffset === b.endOffset
    );
  } catch {
    return false;
  }
}

type PopState = { key: number; pinned: boolean };

export function useDraftHighlights(projectId: ProjectId, activeRange?: Range, noteOpen = false) {
  const store = draftStore(projectId);
  const annotations = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot().draft.annotations,
  );
  const registry = useMemo(() => createHighlightRegistry(), []);
  const cache = useMemo(() => createRangeCache(), []);
  const [pop, setPop] = useState<PopState>();
  const popRef = useRef<PopState | undefined>(pop);
  popRef.current = pop;
  const noteOpenRef = useRef(noteOpen);
  noteOpenRef.current = noteOpen;
  const popHoverRef = useRef<(inside: boolean) => void>(() => {});

  const refreshHighlights = useCallback(
    (current: readonly Annotation[]) => {
      cache.prune(current);
      const next: HighlightEntry[] = [];
      for (const item of current) {
        const key = quoteKey(item);
        const range = cache.rangeFor(item) ?? findDomDraftRange(item, projectId, getRoute());
        if (!range) continue;
        if (next.some((entry) => sameDomRange(entry.range, range))) continue;
        cache.remember(item, range);
        next.push({ key, item, range });
      }
      registry.apply(next);
    },
    [projectId, cache, registry],
  );

  const closePop = useCallback(() => {
    popRef.current = undefined;
    setPop(undefined);
  }, []);

  const openPop = useCallback((key: number, pinned: boolean) => {
    const next = { key, pinned };
    popRef.current = next;
    setPop(next);
  }, []);

  const getPopRange = useCallback(() => {
    const key = popRef.current?.key;
    if (key === undefined) return undefined;
    return registry.entries().find((entry) => entry.key === key)?.range;
  }, [registry]);

  useLayoutEffect(() => {
    refreshHighlights(annotations);
  }, [refreshHighlights, annotations]);

  useEffect(() => {
    return () => {
      registry.clear();
      registry.setActive(undefined);
      cache.clear();
    };
  }, [registry, cache]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshCurrent = () => refreshHighlights(store.snapshot().draft.annotations);
    const unRoute = subscribeRoute(() => {
      refreshCurrent();
      clearTimeout(timer);
      timer = setTimeout(refreshCurrent, 80);
    });
    return () => {
      clearTimeout(timer);
      unRoute();
    };
  }, [refreshHighlights, store]);

  const popItem = pop ? annotations.find((item) => quoteKey(item) === pop.key) : undefined;
  const popRange = pop
    ? (registry.entries().find((entry) => entry.key === pop.key)?.range ??
      (popItem ? cache.rangeFor(popItem) : undefined))
    : undefined;

  useLayoutEffect(() => {
    registry.setActive(activeRange ?? popRange);
  }, [activeRange, popRange, registry]);

  useEffect(() => {
    if (pop && !popItem) closePop();
  }, [pop, popItem, closePop]);

  useEffect(() => {
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let dwellTimer: ReturnType<typeof setTimeout> | undefined;
    let dwellKey: number | undefined;

    const clearDwell = () => {
      clearTimeout(dwellTimer);
      dwellTimer = undefined;
      dwellKey = undefined;
    };
    const scheduleHide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (!popRef.current?.pinned) closePop();
      }, 320);
    };
    popHoverRef.current = (inside: boolean) => {
      clearDwell();
      if (inside) clearTimeout(hideTimer);
      else if (!popRef.current?.pinned) scheduleHide();
    };

    const onMove = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.buttons !== 0) {
        clearDwell();
        return;
      }
      if (noteOpenRef.current || selection.snapshot() || document.querySelector("dialog[open]")) {
        clearDwell();
        return;
      }
      if (event.target instanceof Element && event.target.closest("[data-an-overlay]")) {
        clearDwell();
        return;
      }
      if (!registry.entries().length) {
        clearDwell();
        if (popRef.current && !popRef.current.pinned) scheduleHide();
        return;
      }
      const hit = registry.hitTest(event.clientX, event.clientY);
      if (hit) {
        clearTimeout(hideTimer);
        if (popRef.current?.key === hit.key) {
          clearDwell();
          return;
        }
        if (dwellKey !== hit.key) {
          clearDwell();
          dwellKey = hit.key;
          const targetKey = hit.key;
          dwellTimer = setTimeout(() => {
            dwellTimer = undefined;
            if (noteOpenRef.current) return;
            const currentPop = popRef.current;
            if (currentPop && (currentPop.pinned || currentPop.key === targetKey)) return;
            openPop(targetKey, false);
          }, 450);
        }
        return;
      }
      clearDwell();
      if (popRef.current && !popRef.current.pinned) scheduleHide();
    };

    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-an-overlay]")) return;
      if (noteOpenRef.current || document.querySelector("dialog[open]")) return;
      clearDwell();
      const selectionNow = window.getSelection();
      if (selectionNow && !selectionNow.isCollapsed) {
        closePop();
        return;
      }
      const hit = registry.hitTest(event.clientX, event.clientY);
      if (hit) openPop(hit.key, true);
      else closePop();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !popRef.current || noteOpenRef.current) return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(editable) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      clearDwell();
      closePop();
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", closePop);
    return () => {
      clearTimeout(hideTimer);
      clearDwell();
      popHoverRef.current = () => {};
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", closePop);
    };
  }, [closePop, openPop, registry]);

  return {
    popItem,
    getPopRange,
    closePop,
    rememberRange: cache.remember,
    onPopHover: (inside: boolean) => popHoverRef.current(inside),
  };
}
