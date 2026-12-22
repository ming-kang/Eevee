import type { ProjectId } from "@eevee/protocol";
import { ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, useAction } from "./api.ts";
import { appendAnnotation, routerDraftKey } from "./drafts.ts";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { type Annotation, annotationBlock, type Quote, type QuoteAnchor } from "./quote.ts";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { AskField } from "./thread-card.tsx";
import { showError } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";
import { getDraftStore, type useDraft } from "./use-draft.ts";

type Prompt = {
  item: Annotation;
  x: number;
  y: number;
  parent: HTMLElement;
  drafted?: number;
};

type Outcome = { sent: true } | { sent?: undefined; count: number };

function position({ x, y }: Prompt) {
  return {
    left: Math.max(8, Math.min(x - 156, window.innerWidth - 320)),
    top: Math.max(8, Math.min(y + 8, window.innerHeight - 212)),
  };
}

function AnnotationPrompt({
  projectId,
  prompt,
  add,
  close,
  visit,
}: {
  projectId: ProjectId;
  prompt: Prompt;
  add: (item: Annotation) => number | undefined;
  close: () => void;
  visit: () => void;
}) {
  const { t } = useI18n();
  const [outcome, setOutcome] = useState<Outcome | undefined>(
    prompt.drafted === undefined ? undefined : { count: prompt.drafted },
  );
  const [text, setText] = useState("");
  const [draftBusy, setDraftBusy] = useState(false);
  const request = useRef<{ text: string; id: string }>(undefined);
  const sending = useAction();
  const popup = useRef<HTMLDivElement>(null);
  useOverlay(true, close);
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !popup.current?.contains(event.target)) close();
    }
    const timer = outcome ? window.setTimeout(close, 3200) : undefined;
    const parent = prompt.parent;
    document.addEventListener("pointerdown", outside, true);
    parent.addEventListener("close", close);
    return () => {
      window.clearTimeout(timer);
      parent.removeEventListener("close", close);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [outcome, prompt, close]);
  const item = (feedback: string) => ({ ...prompt.item, ...(feedback && { feedback }) });
  function save(feedback: string) {
    const count = add(item(feedback));
    if (count === undefined) setDraftBusy(true);
    else setOutcome({ count });
  }
  function send(feedback: string) {
    const message = annotationBlock([item(feedback)]);
    if (request.current?.text !== message)
      request.current = { text: message, id: crypto.randomUUID() };
    const { id: requestId } = request.current;
    void sending.run(async () => {
      await api.sendRouterMessage(projectId, { text: message, mode: "followUp", requestId });
      setOutcome({ sent: true });
    });
  }
  return createPortal(
    <div ref={popup} className="annotation-prompt" style={position(prompt)}>
      {outcome ? (
        <button
          className="row"
          type="button"
          onClick={() => {
            close();
            visit();
          }}
        >
          {outcome.sent
            ? t("Sent to Router")
            : t("Added · {count} annotations", { count: outcome.count })}{" "}
          <span>{t(outcome.sent ? "View conversation" : "View draft")}</span>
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
          <AskField
            focus
            label={t("Ask about this passage…")}
            text={text}
            setText={setText}
            submit={send}
            submitDraft={save}
            blocked={sending.busy ? t("Sending…") : undefined}
          />
          <ErrorLine
            message={
              sending.error || (draftBusy ? t("Draft busy. Try again in a moment.") : undefined)
            }
          />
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
  const add = useCallback(
    (item: Annotation) => {
      const store = getDraftStore(routerDraftKey(projectId));
      if (store.snapshot().busy) return;
      store.change((current) => appendAnnotation(current, item));
      return store.snapshot().draft.annotations?.length;
    },
    [projectId],
  );
  const quote = useCallback<Quote>(
    (text, source, point, intent = "ask") => {
      const excerpt = text.trim();
      if (!excerpt) return;
      const item: Annotation = { excerpt, ...(source ? { source } : {}) };
      const drafted = intent === "draft" ? add(item) : undefined;
      if (intent === "draft" && drafted === undefined) {
        showError("Draft busy. Try again in a moment.");
        return;
      }
      const rect = document.activeElement?.getBoundingClientRect();
      seq.current++;
      setPrompt({
        item,
        drafted,
        x: point?.x ?? rect?.left ?? 0,
        y: point?.y ?? rect?.bottom ?? 0,
        parent: document.querySelector<HTMLDialogElement>("dialog[open]") ?? document.body,
      });
    },
    [add],
  );
  return {
    quote,
    add,
    prompt: prompt && (
      <AnnotationPrompt
        key={seq.current}
        projectId={projectId}
        prompt={prompt}
        add={add}
        close={close}
        visit={visit}
      />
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
      {item.excerpt && <span title={item.excerpt}>{item.excerpt}</span>}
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
