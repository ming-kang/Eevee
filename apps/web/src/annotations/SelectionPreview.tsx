import type { Annotation, ProjectId } from "@eevee/protocol";
import type { RefObject } from "react";
import { quoteKey } from "../composer/back-layer-model.ts";
import { addAnnotation } from "../composer/draft-actions.ts";
import { draftStore } from "../composer/draft-store.ts";
import { useLocale } from "../i18n.ts";
import { getRoute, subscribeRoute } from "../router-store.ts";
import { AnnotateIcon } from "../ui/AnnotateIcon.tsx";
import { Button } from "../ui/index.ts";
import { QuoteIcon } from "../ui/QuoteIcon.tsx";
import { addDraftNote, removeDraftAnnotation, replaceDraftFeedback } from "./draft-notes.ts";
import { findDomDraftRange } from "./highlights.ts";
import { NoteEditorOverlay, NotePop, type NoteSessionData } from "./NoteOverlays.tsx";
import {
  boundsFor,
  domSelectionBox,
  fallbackAnchorBox,
  intersectsBox,
  rangeAnchorBox,
} from "./overlay-geometry.ts";
import { placeToolbar, rectBox } from "./placement.ts";
import { available, historyAnnotation, type Preview } from "./selection.ts";
import { useDraftHighlights } from "./use-draft-highlights.ts";
import { usePendingSelection } from "./use-pending-selection.ts";
import { selection, useTextSelection } from "./use-selection.ts";
import "./selection.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

type Props = {
  projectId: ProjectId;
  area: RefObject<HTMLTextAreaElement | null>;
};

type ActiveNote = {
  session: NoteSessionData;
  initialText: string;
  targetKey?: number;
};

function routeContextKey() {
  const route = getRoute();
  return JSON.stringify([
    route.projectId ?? "",
    route.view,
    route.ticketId ?? "",
    route.workerId ?? "",
    route.path ?? "",
    route.ws ?? "",
    route.entry ?? "",
  ]);
}

export function SelectionPreview({ projectId, area }: Props) {
  const zh = useLocale() === "zh-CN";
  const t = {
    quote: zh ? "引用" : "Quote",
    annotate: zh ? "批注" : "Annotate",
    edit: zh ? "改批注" : "Edit note",
    add: zh ? "写批注" : "Add note",
    remove: zh ? "移除引用" : "Remove quote",
    placeholder: zh ? "写一句批注…" : "Write a note…",
    noteLabel: zh ? "选段批注" : "Passage note",
  };

  const pending = useSyncExternalStore(selection.subscribe, selection.snapshot);
  const [barPos, setBarPos] = useState<{ left: number; top: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<ActiveNote>();
  const noteRef = useRef<ActiveNote | undefined>(undefined);
  const sessionCounter = useRef(0);

  const setActiveNote = useCallback((next?: ActiveNote) => {
    noteRef.current = next;
    setNote(next);
  }, []);

  const { popItem, getPopRange, closePop, rememberRange, onPopHover } = useDraftHighlights(
    projectId,
    note?.session.range,
    !!note,
  );

  const showBar =
    !!pending && pending.projectId === projectId && !note && getRoute().projectId === projectId;

  const updateBar = useCallback(
    (override?: Preview) => {
      const current = override ?? selection.snapshot();
      if (!current || current.projectId !== projectId || noteRef.current) {
        setBarPos(null);
        return;
      }
      if (getRoute().projectId !== projectId) {
        setBarPos(null);
        return;
      }
      const range = current.range;
      const anchor =
        (range && rangeAnchorBox(range)) || domSelectionBox() || fallbackAnchorBox(current.item);
      if (!anchor) {
        setBarPos(null);
        return;
      }
      const bounds = boundsFor(range?.commonAncestorContainer ?? null);
      if (!intersectsBox(anchor, bounds)) {
        setBarPos(null);
        return;
      }
      const el = barRef.current;
      const size = el?.offsetWidth
        ? { width: el.offsetWidth, height: el.offsetHeight }
        : { width: 190, height: 38 };
      setBarPos(placeToolbar(anchor, size, bounds));
    },
    [projectId],
  );

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => updateBar());
    };
    updateBar();
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [updateBar]);

  useLayoutEffect(() => {
    if (note) {
      setBarPos(null);
      return;
    }
    updateBar(pending);
  }, [pending, note, updateBar]);

  const cancelPending = useCallback((pid: ProjectId) => {
    selection.take(pid)?.clear();
    setBarPos(null);
  }, []);

  const confirmPending = useCallback(
    (pid: ProjectId) => {
      const current = selection.take(pid);
      if (!current || getRoute().projectId !== pid) return;
      const store = draftStore(pid);
      const state = store.snapshot();
      if (!available(state) || current.draft !== state.draft) return;
      current.clear();
      setBarPos(null);
      const added = addAnnotation(pid, current.item);
      if (added) rememberRange(added, current.range);
    },
    [rememberRange],
  );

  const addFollowUp = useCallback(
    (item: Annotation, range?: Range) => {
      const added = addDraftNote(draftStore(projectId), item, "");
      if (added) rememberRange(added, range);
    },
    [projectId, rememberRange],
  );

  const handleDrop = useCallback(() => setBarPos(null), []);

  usePendingSelection({
    projectId,
    area,
    cancelPending,
    confirmPending,
    addFollowUp,
    onDrop: handleDrop,
  });

  useEffect(() => {
    closePop();
    setActiveNote(undefined);
    let lastRoute = routeContextKey();
    const unRoute = subscribeRoute(() => {
      const nextRoute = routeContextKey();
      if (nextRoute === lastRoute) return;
      lastRoute = nextRoute;
      selection.take(projectId);
      setBarPos(null);
      setActiveNote(undefined);
      closePop();
    });
    return () => {
      unRoute();
      selection.take(projectId);
      setActiveNote(undefined);
      closePop();
    };
  }, [projectId, closePop, setActiveNote]);

  const openNoteForSelection = useCallback(
    (pid: ProjectId) => {
      const current = selection.take(pid);
      if (!current || current.projectId !== pid || getRoute().projectId !== pid) return;
      const state = draftStore(pid).snapshot();
      if (!available(state) || current.draft !== state.draft) return;
      const range = current.range?.cloneRange();
      const anchor = (range && rangeAnchorBox(range)) || fallbackAnchorBox(current.item);
      current.clear();
      setBarPos(null);
      closePop();
      const session: NoteSessionData = {
        id: ++sessionCounter.current,
        projectId: pid,
        item: current.item,
        range,
        anchor: anchor ?? rectBox(window.innerWidth / 2 - 150, 120, 300, 30),
      };
      setActiveNote({ session, initialText: "" });
    },
    [closePop, setActiveNote],
  );

  const openNoteForExisting = useCallback(
    (pid: ProjectId, target: Annotation) => {
      const store = draftStore(pid);
      const key = quoteKey(target);
      const live = store.snapshot().draft.annotations.find((entry) => quoteKey(entry) === key);
      if (!live) return;
      const range = getPopRange() ?? findDomDraftRange(live, projectId, getRoute())?.cloneRange();
      closePop();
      const session: NoteSessionData = {
        id: ++sessionCounter.current,
        projectId: pid,
        item: live,
        range,
        anchor:
          (range && rangeAnchorBox(range)) || fallbackAnchorBox(live) || rectBox(200, 120, 300, 30),
      };
      setActiveNote({ session, initialText: live.feedback ?? "", targetKey: key });
    },
    [closePop, getPopRange, projectId, setActiveNote],
  );

  const onNoteCommit = useCallback(
    (text: string) => {
      const current = noteRef.current;
      if (!current) return;
      const store = draftStore(projectId);
      if (getRoute().projectId !== projectId || current.session.projectId !== projectId) {
        setActiveNote(undefined);
        return;
      }
      if (current.targetKey !== undefined) {
        const key = current.targetKey;
        const target = store.snapshot().draft.annotations.find((entry) => quoteKey(entry) === key);
        if (target && target.excerpt === current.session.item.excerpt)
          replaceDraftFeedback(store, target, text);
        setActiveNote(undefined);
        return;
      }
      const added = addDraftNote(store, { ...current.session.item }, text);
      if (!added) return;
      rememberRange(added, current.session.range);
      setActiveNote(undefined);
    },
    [projectId, setActiveNote, rememberRange],
  );

  useTextSelection(projectId, (element, excerpt) => {
    const root = element.closest<HTMLElement>(
      ".hs-context .hs-scroll [data-entry-id][data-conversation-id]",
    );
    if (root) return historyAnnotation(root.dataset, excerpt);
  });

  const popRange = popItem ? getPopRange() : undefined;

  return (
    <>
      {showBar &&
        createPortal(
          <div
            ref={barRef}
            className="an-selection-bar"
            data-an-overlay="true"
            role="toolbar"
            aria-label={t.quote}
            style={{
              left: barPos?.left ?? -9999,
              top: barPos?.top ?? -999,
              visibility: barPos ? "visible" : "hidden",
            }}
            onPointerDown={(event) => event.preventDefault()}
          >
            <Button
              size="sm"
              variant="ghost"
              className="an-tool"
              title={t.quote}
              aria-label={t.quote}
              aria-keyshortcuts="Control+I Meta+I"
              onClick={() => confirmPending(projectId)}
            >
              <QuoteIcon size={14} />
              <span>{t.quote}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="an-tool"
              title={t.annotate}
              aria-label={t.annotate}
              onClick={() => openNoteForSelection(projectId)}
            >
              <AnnotateIcon size={16} />
              <span>{t.annotate}</span>
            </Button>
          </div>,
          document.body,
        )}
      {note && (
        <NoteEditorOverlay
          key={note.session.id}
          session={note.session}
          initialText={note.initialText}
          placeholder={t.placeholder}
          label={t.noteLabel}
          onCommit={onNoteCommit}
          onCancel={() => setActiveNote(undefined)}
        />
      )}
      {popItem && (
        <NotePop
          projectId={projectId}
          item={popItem}
          getRange={getPopRange}
          anchor={
            (popRange && rangeAnchorBox(popRange)) ||
            fallbackAnchorBox(popItem) ||
            rectBox(window.innerWidth / 2 - 120, 120, 240, 20)
          }
          labels={{ edit: t.edit, add: t.add, remove: t.remove }}
          onClose={closePop}
          onEdit={() => openNoteForExisting(projectId, popItem)}
          onRemove={() => {
            const key = quoteKey(popItem);
            const store = draftStore(projectId);
            const live = store
              .snapshot()
              .draft.annotations.find((entry) => quoteKey(entry) === key);
            closePop();
            if (live) removeDraftAnnotation(store, live);
          }}
          onHover={onPopHover}
        />
      )}
    </>
  );
}
