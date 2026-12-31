import type { Annotation, ProjectId } from "@eevee/protocol";
import { ArrowUpRight, Check, X } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { AnnotationSource, useAnnotationLink } from "../annotations/AnnotationSource.tsx";
import { formatHash } from "../route.ts";
import { AnnotateIcon } from "../ui/AnnotateIcon.tsx";
import { IconButton, pushToast } from "../ui/index.ts";
import { QuoteIcon } from "../ui/QuoteIcon.tsx";
import { editQuote, removeQuote } from "./back-layer-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { composing } from "./input-model.ts";
import { useLabels } from "./labels.ts";

export function QuoteRow({
  projectId,
  store,
  item,
  first,
  layout,
  active,
  select,
  children,
}: {
  projectId: ProjectId;
  store: DraftStore;
  item: Annotation;
  first: boolean;
  layout: "folded" | "list" | "single";
  active?: "write" | "read";
  select: (action: "toggle" | "write" | "read") => void;
  children?: ReactNode;
}) {
  const t = useLabels();
  const link = useAnnotationLink(projectId, item);
  const selected = !!active;
  const writing = active === "write";
  const excerpt = item.excerpt || link?.label || t.annotation;
  function annotate() {
    select("write");
  }
  function remove() {
    const draft = store.snapshot().draft;
    if (!draft.annotations.includes(item)) return;
    const { next, undo } = removeQuote(draft, item);
    store.change(() => next);
    pushToast({ title: t.removed, action: { label: t.undo, run: () => store.change(undo) } });
  }
  function change(note: string) {
    store.change((draft) => editQuote(draft, item, note));
  }
  return (
    <div className="cmp-excerpt" data-selected={selected}>
      <div className="cmp-strip">
        {first && <QuoteIcon size={16} />}
        <button
          type="button"
          className="cmp-line"
          aria-expanded={selected}
          onClick={() => select("toggle")}
        >
          {excerpt}
        </button>
        {layout === "single" && link && item.excerpt && (
          <span className="cmp-origin">
            <AnnotationSource link={link} />
          </span>
        )}
        {!writing && layout !== "folded" && (
          <div className="cmp-excerpt-actions">
            <IconButton size="sm" aria-label={t.annotate} onClick={annotate}>
              <AnnotateIcon />
            </IconButton>
            <IconButton size="sm" aria-label={`${t.remove} ${t.annotation}`} onClick={remove}>
              <X size={16} />
            </IconButton>
          </div>
        )}
        {children}
      </div>
      {selected && link && (
        <a className="cmp-source" href={formatHash(link.route)} title={t.source}>
          <span>{link.label}</span>
          <ArrowUpRight size={13} />
        </a>
      )}
      {writing ? (
        <NoteEditor item={item} change={change} finish={() => select("read")} />
      ) : (
        layout === "list" &&
        item.feedback && (
          <button className="cmp-remark" type="button" onClick={annotate}>
            {item.feedback}
          </button>
        )
      )}
    </div>
  );
}

function NoteEditor({
  item,
  change,
  finish,
}: {
  item: Annotation;
  change: (note: string) => void;
  finish: () => void;
}) {
  const t = useLabels();
  const node = useRef<HTMLTextAreaElement>(null);
  const ime = useRef(false);
  const ended = useRef(0);
  const original = useRef(item.feedback ?? "");
  useLayoutEffect(() => {
    node.current?.focus();
  }, []);
  function close(save: boolean) {
    if (!save) change(original.current);
    finish();
  }
  return (
    <fieldset
      className="cmp-note"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close(true);
      }}
    >
      <textarea
        ref={node}
        rows={1}
        aria-label={t.annotate}
        placeholder={t.feedback}
        value={item.feedback ?? ""}
        onChange={(event) => change(event.currentTarget.value)}
        onCompositionStart={() => {
          ime.current = true;
        }}
        onCompositionEnd={() => {
          ime.current = false;
          if (/Apple/.test(navigator.vendor)) ended.current = performance.now();
        }}
        onKeyDown={(event) => {
          if (composing(event.nativeEvent, ime.current)) return;
          const recent = ended.current && performance.now() - ended.current < 500;
          ended.current = 0;
          if (event.key !== "Escape" && (event.key !== "Enter" || event.shiftKey)) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && !recent) close(event.key === "Enter");
        }}
      />
      <IconButton
        size="sm"
        aria-label={t.save}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => close(true)}
      >
        <Check size={16} />
      </IconButton>
      <IconButton
        size="sm"
        aria-label={t.cancel}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => close(false)}
      >
        <X size={16} />
      </IconButton>
    </fieldset>
  );
}
