import type { Annotation, ProjectId } from "@eevee/protocol";
import { X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatHash } from "../route.ts";
import { AnnotateIcon } from "../ui/AnnotateIcon.tsx";
import { IconButton } from "../ui/index.ts";
import { AnnotationSource, useAnnotationLink } from "./AnnotationSource.tsx";
import { boundsFor, rangeAnchorBox } from "./overlay-geometry.ts";
import { placeNoteEditor, type RectBox } from "./placement.ts";

export type NoteSessionData = {
  id: number;
  projectId: ProjectId;
  item: Annotation;
  range?: Range;
  anchor: RectBox;
};

export function NoteEditorOverlay({
  session,
  initialText,
  placeholder,
  label,
  onCommit,
  onCancel,
}: {
  session: NoteSessionData;
  initialText: string;
  placeholder: string;
  label: string;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [pos, setPos] = useState(() => ({
    left: session.anchor.left,
    top: session.anchor.bottom + 6,
    width: 300,
  }));
  const boxRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && boxRef.current?.contains(target)) return;
      cancelRef.current();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const resizeField = useCallback(() => {
    const area = areaRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(180, Math.max(32, area.scrollHeight))}px`;
  }, []);

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    resizeField();
    area.focus({ preventScroll: true });
    area.setSelectionRange(area.value.length, area.value.length);
  }, [resizeField]);

  useLayoutEffect(() => {
    let raf = 0;
    const update = () => {
      const box = boxRef.current;
      if (!box) return;
      const anchor = (session.range && rangeAnchorBox(session.range)) || session.anchor;
      const bounds = boundsFor(session.range?.commonAncestorContainer ?? null);
      const width = Math.min(320, Math.max(240, bounds.width - 12));
      const next = placeNoteEditor(anchor, { width, height: box.offsetHeight }, bounds);
      const left = Math.max(
        bounds.left,
        Math.min(next.left, Math.max(bounds.left, window.innerWidth - width - 8)),
      );
      const top = Math.max(
        8,
        Math.min(next.top, Math.max(8, window.innerHeight - box.offsetHeight - 8)),
      );
      setPos({ left, top, width });
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    update();
    const observer = new ResizeObserver(schedule);
    if (boxRef.current) observer.observe(boxRef.current);
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [session]);

  return createPortal(
    <div
      ref={boxRef}
      className="an-note-editor"
      data-an-overlay="true"
      data-an-editor="true"
      style={{ left: pos.left, top: pos.top, width: pos.width }}
    >
      <textarea
        ref={areaRef}
        rows={1}
        value={text}
        aria-label={label}
        placeholder={placeholder}
        onChange={(event) => {
          setText(event.currentTarget.value);
          resizeField();
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          const composingNow =
            composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
          if (event.key === "Escape") {
            if (composingNow) return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey && !composingNow) {
            event.preventDefault();
            event.stopPropagation();
            onCommit(text);
          }
        }}
      />
    </div>,
    document.body,
  );
}

export function NotePop({
  projectId,
  item,
  getRange,
  anchor,
  labels,
  onClose,
  onEdit,
  onRemove,
  onHover,
}: {
  projectId: ProjectId;
  item: Annotation;
  getRange: () => Range | undefined;
  anchor: RectBox;
  labels: { edit: string; add: string; remove: string };
  onClose: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onHover: (inside: boolean) => void;
}) {
  const link = useAnnotationLink(projectId, item);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();

  useEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const enter = () => onHover(true);
    const leave = () => onHover(false);
    el.addEventListener("pointerenter", enter);
    el.addEventListener("pointerleave", leave);
    return () => {
      el.removeEventListener("pointerenter", enter);
      el.removeEventListener("pointerleave", leave);
    };
  }, [onHover]);

  useLayoutEffect(() => {
    let raf = 0;
    const update = () => {
      const el = popRef.current;
      if (!el) return;
      const range = getRange();
      const live = range && rangeAnchorBox(range);
      const current = live ?? anchor;
      const bounds = boundsFor(range?.commonAncestorContainer ?? null);
      const width = Math.min(320, Math.max(200, Math.min(el.offsetWidth || 280, bounds.width - 8)));
      const height = el.offsetHeight || 80;
      const left = Math.max(
        bounds.left,
        Math.min(current.left, Math.max(bounds.left, bounds.right - width)),
      );
      const above = current.top - height - 8;
      const below = current.bottom + 8;
      const rawTop = above >= bounds.top ? above : below + height <= bounds.bottom ? below : above;
      const top = Math.max(bounds.top, Math.min(rawTop, bounds.bottom - height));
      setPos({ left: Math.round(left), top: Math.round(top) });
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [anchor, getRange]);

  return createPortal(
    <div
      ref={popRef}
      className="an-note-pop"
      data-an-overlay="true"
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <div className="an-pop-head">
        {link ? (
          <a
            className="an-pop-src"
            href={formatHash(link.route)}
            title={link.label}
            onClick={() => onClose()}
          >
            <AnnotationSource link={link} />
          </a>
        ) : (
          <span className="an-pop-src" title={item.excerpt}>
            <AnnotationSourceFallback item={item} />
          </span>
        )}
        <div className="an-pop-actions">
          <IconButton
            size="sm"
            title={item.feedback ? labels.edit : labels.add}
            aria-label={item.feedback ? labels.edit : labels.add}
            onClick={onEdit}
          >
            <AnnotateIcon size={16} />
          </IconButton>
          <IconButton size="sm" title={labels.remove} aria-label={labels.remove} onClick={onRemove}>
            <X size={13} />
          </IconButton>
        </div>
      </div>
      {item.feedback && <div className="an-pop-text">{item.feedback}</div>}
    </div>,
    document.body,
  );
}

function AnnotationSourceFallback({ item }: { item: Annotation }) {
  return <>{item.source?.kind === "file" ? item.source.path : (item.excerpt ?? "")}</>;
}
