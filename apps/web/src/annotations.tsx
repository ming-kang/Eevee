import type { ProjectId } from "@eevee/protocol";
import { ChevronRight, Plus, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createCompositionGuard } from "./composition-guard.ts";
import { appendAnnotation, routerDraftKey } from "./drafts.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { Annotation, Quote, QuoteAnchor } from "./quote.ts";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { getDraftStore, type useDraft } from "./use-draft.ts";

type Prompt = {
  item: Annotation;
  x: number;
  y: number;
  parent: HTMLElement;
};

function position({ x, y }: Prompt) {
  return {
    left: Math.max(8, Math.min(x - 156, window.innerWidth - 320)),
    top: Math.max(8, Math.min(y + 8, window.innerHeight - 212)),
  };
}

function AnnotationPrompt({
  prompt,
  add,
  close,
  visit,
}: {
  prompt: Prompt;
  add: (item: Annotation) => number | undefined;
  close: () => void;
  visit: () => void;
}) {
  const { t } = useI18n();
  const [guard] = useState(() => createCompositionGuard());
  const [count, setCount] = useState<number>();
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, []);
  useEscapeLayer(true, close);
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !popup.current?.contains(event.target)) close();
    }
    const timer = count ? window.setTimeout(close, 3200) : undefined;
    const parent = prompt.parent;
    document.addEventListener("pointerdown", outside, true);
    parent.addEventListener("close", close);
    return () => {
      window.clearTimeout(timer);
      parent.removeEventListener("close", close);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [count, prompt, close]);
  function save() {
    const feedback = field.current?.value.trim();
    const total = add({ ...prompt.item, ...(feedback ? { feedback } : {}) });
    if (total === undefined) setBusy(true);
    else setCount(total);
  }
  return createPortal(
    <div ref={popup} className="annotation-prompt" style={position(prompt)}>
      {count ? (
        <button
          className="row"
          type="button"
          onClick={() => {
            close();
            visit();
          }}
        >
          {t("Added · {count} annotations", { count })} <span>{t("View draft")}</span>
          <ChevronRight />
        </button>
      ) : (
        <>
          <div className="flex items-center gap-1">
            <span className="truncate grow text-xs text-muted">{prompt.item.excerpt}</span>
            <button type="button" className="icon" onClick={close} aria-label={t("Cancel")}>
              <X />
            </button>
          </div>
          <textarea
            ref={field}
            rows={2}
            placeholder={t("Add feedback (optional)")}
            aria-label={t("Add feedback (optional)")}
            onCompositionEnd={() => guard.markCompositionEnd()}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (guard.swallowKeyDown(event.key)) {
                event.preventDefault();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (!event.repeat) save();
              }
            }}
          />
          <div className="flex justify-end items-center gap-2">
            {busy && (
              <span role="alert" className="text-xs">
                {t("Draft busy. Try again in a moment.")}
              </span>
            )}
            <button type="button" className="button primary" onClick={save}>
              <Plus />
              {t("Add to draft")}
            </button>
          </div>
        </>
      )}
    </div>,
    prompt.parent,
  );
}

export function useAnnotations(projectId: ProjectId, visit: () => void) {
  const [prompt, setPrompt] = useState<Prompt>();
  const seq = useRef(0);
  const close = useCallback(() => setPrompt(undefined), []);
  const quote = useCallback<Quote>((text, source, point) => {
    const excerpt = text.trim();
    if (!excerpt) return;
    const rect = document.activeElement?.getBoundingClientRect();
    seq.current++;
    setPrompt({
      item: { excerpt, ...(source ? { source } : {}) },
      x: point?.x ?? rect?.left ?? 0,
      y: point?.y ?? rect?.bottom ?? 0,
      parent: document.querySelector<HTMLDialogElement>("dialog[open]") ?? document.body,
    });
  }, []);
  const add = useCallback(
    (item: Annotation) => {
      const store = getDraftStore(routerDraftKey(projectId));
      if (store.snapshot().busy) return;
      store.change((current) => appendAnnotation(current, item));
      return store.snapshot().draft.annotations?.length;
    },
    [projectId],
  );
  return {
    quote,
    add,
    prompt: prompt && (
      <AnnotationPrompt key={seq.current} prompt={prompt} add={add} close={close} visit={visit} />
    ),
  };
}

type OpenSource = (source: QuoteAnchor, excerpt?: string) => void;

function Excerpt({ item, open }: { item: Annotation; open?: OpenSource }) {
  return (
    <>
      {item.source && (
        <QuoteAnchorLabel
          anchor={item.source}
          open={open && ((anchor) => open(anchor, item.excerpt))}
        />
      )}
      <span title={item.excerpt}>{item.excerpt}</span>
    </>
  );
}

function annotationRows(items: Annotation[]) {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const id = JSON.stringify([item.source, item.excerpt]);
    const occurrence = counts.get(id) ?? 0;
    counts.set(id, occurrence + 1);
    return { item, key: `${id}:${occurrence}` };
  });
}

export function SentAnnotations({ items, open }: { items: Annotation[]; open?: OpenSource }) {
  return annotationRows(items).map(({ item, key }) => (
    <div className="sent-annotation" key={key}>
      <blockquote className="user-reply-quote" data-anchored="true">
        <Excerpt item={item} open={open} />
      </blockquote>
      {item.feedback && <p>{item.feedback}</p>}
    </div>
  ));
}

export function DraftAnnotations({
  input,
  locked,
  open,
}: {
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  open?: OpenSource;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const items = input.draft.annotations;
  if (!items?.length) return null;
  function update(index: number, feedback?: string) {
    input.store.change((current) => ({
      ...current,
      annotations: current.annotations?.flatMap((item, i) =>
        i !== index ? [item] : feedback === undefined ? [] : [{ ...item, feedback }],
      ),
    }));
  }
  return (
    <div className="annotation-tray">
      <button
        type="button"
        className="queue-tray-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight className={expanded ? "rotate-90" : undefined} />
        {t("{count} annotations", { count: items.length })}
      </button>
      {expanded && (
        <ul>
          {annotationRows(items).map(({ item, key }, index) => (
            <li key={key} className="composer-reply">
              <div className="composer-reply-body">
                <Excerpt item={item} open={open} />
                <textarea
                  rows={1}
                  aria-label={t("Feedback {index}", { index: index + 1 })}
                  placeholder={t("Add feedback (optional)")}
                  disabled={locked}
                  value={item.feedback ?? ""}
                  onChange={(event) => update(index, event.currentTarget.value)}
                />
              </div>
              <button
                type="button"
                className="composer-reply-dismiss"
                aria-label={t("Remove annotation")}
                disabled={locked}
                onClick={() => update(index)}
              >
                <X />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
