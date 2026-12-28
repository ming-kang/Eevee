import type { ProjectId } from "@eevee/protocol";
import { ChevronRight, Plus, X } from "lucide-react";
import { useCallback, useState } from "react";
import { appendAnnotation, routerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import type { Annotation, Quote, QuoteAnchor, QuoteIntent } from "./quote.ts";
import { QuoteAnchorLabel, useSelectionPreview } from "./selection-quote.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { showError, showToast } from "./toast.ts";
import { getDraftStore, type useDraft } from "./use-draft.ts";

export function useAnnotations(projectId: ProjectId, visit: () => void) {
  const ask = useCallback(
    (item: Annotation, intent: QuoteIntent = "ask") => {
      const store = getDraftStore(routerDraftKey(projectId));
      if (store.snapshot().busy) {
        showError("Draft busy. Try again in a moment.");
        return;
      }
      store.change((current) => appendAnnotation(current, item));
      if (intent === "ask") visit();
      else showToast("Added to draft");
    },
    [projectId, visit],
  );
  const quote = useCallback<Quote>(
    (text, source, intent) => {
      const excerpt = text.trim();
      if (excerpt) ask({ excerpt, source }, intent);
    },
    [ask],
  );
  return { quote, ask };
}

type OpenSource = (source: QuoteAnchor, excerpt?: string) => void;

function Excerpt({ item, open }: { item: Annotation; open?: OpenSource }) {
  return (
    <>
      {item.source && (
        <QuoteAnchorLabel<QuoteAnchor>
          anchor={item.source}
          open={open && ((anchor) => open(anchor, item.excerpt))}
        />
      )}
      {item.excerpt && <span title={item.excerpt}>{item.excerpt}</span>}
    </>
  );
}

export function SelectionPreview({ locked }: { locked: boolean }) {
  const { t } = useI18n();
  const preview = useSelectionPreview();
  if (!preview) return null;
  return (
    <div className="composer-reply selection-preview">
      <button
        className="composer-reply-body"
        data-quote-selection
        type="button"
        title={shortcutHint(t("Ask Router"), "composer")}
        aria-label={t("Quote selection")}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => preview.choose("ask")}
        disabled={locked}
      >
        <Excerpt item={preview.item} />
      </button>
      <button
        type="button"
        className="composer-reply-dismiss"
        aria-label={t("Add to draft")}
        title={t("Add to draft")}
        disabled={locked}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => preview.choose("draft")}
      >
        <Plus />
      </button>
      <button
        type="button"
        className="composer-reply-dismiss"
        aria-label={t("Clear selection")}
        title={t("Clear selection")}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => preview.choose()}
      >
        <X />
      </button>
    </div>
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
  if (items.length === 1 && items[0] && items[0].feedback === undefined) {
    return (
      <div className="composer-reply">
        <div className="composer-reply-body">
          <Excerpt item={items[0]} open={open} />
        </div>
        <button
          type="button"
          className="composer-reply-dismiss"
          aria-label={t("Remove annotation")}
          disabled={locked}
          onClick={() => update(0)}
        >
          <X />
        </button>
      </div>
    );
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
                  placeholder={t("Add feedback…")}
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
