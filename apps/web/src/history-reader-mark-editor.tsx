import { MARK_TEXT_LIMIT } from "@eevee/protocol";
import { Bookmark, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { useAction } from "./api.ts";
import { type MarkDraft, treePreview } from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { ErrorLine } from "./ui.tsx";

export function HistoryMarkEditor({
  draft,
  setDraft,
  action,
  save,
  cancel,
}: {
  draft: MarkDraft;
  setDraft: (draft: MarkDraft) => void;
  action: ReturnType<typeof useAction>;
  save: (mark: MarkDraft, remove?: boolean) => void;
  cancel: () => void;
}) {
  const { t } = useI18n();
  const textarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    textarea.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="mark-editor" aria-label={t("Marks and references")}>
      <div className="mark-editor-head">
        <Bookmark aria-hidden="true" />
        <span className="truncate">
          {treePreview(draft.target) ||
            (draft.target.imageCount
              ? t("{count} attachments", { count: draft.target.imageCount })
              : t("Mark message"))}
        </span>
      </div>
      <textarea
        ref={textarea}
        rows={2}
        maxLength={MARK_TEXT_LIMIT}
        disabled={action.busy}
        aria-label={t("Edit mark")}
        placeholder={t("Add a note")}
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      {draft.references.length > 0 && (
        <div className="mark-links">
          {draft.references.map((id) => (
            <button
              type="button"
              key={id}
              disabled={action.busy}
              aria-label={t("Remove {name}", { name: `m-${id}` })}
              onClick={() =>
                setDraft({
                  ...draft,
                  references: draft.references.filter((value) => value !== id),
                })
              }
            >
              m-{id}
              <X aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      <ErrorLine message={action.error} />
      <div className="mark-editor-actions">
        {draft.target.marks.some((mark) => mark.author === "user") && (
          <button
            type="button"
            className="button mr-auto"
            disabled={action.busy}
            onClick={() => save(draft, true)}
          >
            {t("Remove mark")}
          </button>
        )}
        <button type="button" className="button" disabled={action.busy} onClick={cancel}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => save(draft)}
        >
          {t("Save")}
        </button>
      </div>
    </section>
  );
}
