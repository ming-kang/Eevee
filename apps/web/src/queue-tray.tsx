import type { InputMode, QueuedConversationInput } from "@eevee/protocol";
import { ArrowUp, ChevronDown, ChevronUp, Paperclip, Pencil, X } from "lucide-react";
import { type RefObject, useState } from "react";
import { queuedAttachments, queuedRowText, queueView } from "./composer-queue.ts";
import {
  type Draft,
  editQueuedDraft,
  emptyDraft,
  type QueuedContent,
  restoreInputs,
} from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { showToast } from "./toast.ts";
import type { useDraft } from "./use-draft.ts";

type TrayItem = QueuedConversationInput | Draft;

export function QueueTray({
  queued,
  input,
  locked,
  textarea,
  withdraw,
  resend,
}: {
  queued: readonly QueuedConversationInput[];
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  textarea: RefObject<HTMLTextAreaElement | null>;
  withdraw: (id: number) => Promise<QueuedContent | undefined>;
  resend: (content: QueuedContent, mode: InputMode) => Promise<void>;
}) {
  const { t } = useI18n();
  const { draft, store } = input;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<number | Draft>();
  const multiple = queued.length > 1;
  if (!multiple && open) setOpen(false);
  const detached = draft.detached ?? [];
  if (!queued.length && !detached.length) return null;

  async function edit({ id, mode }: QueuedConversationInput) {
    if (locked || draft.paused) return;
    const content = await withdraw(id);
    if (!content) return;
    store.swap((current) => editQueuedDraft(current, restoreInputs(emptyDraft(), [content]), mode));
    textarea.current?.focus({ preventScroll: true });
  }

  async function remove({ id, mode }: QueuedConversationInput) {
    const content = await withdraw(id);
    if (!content) return;
    showToast("Removed from the queue", undefined, {
      action: { label: "Undo", run: () => void resend(content, mode) },
    });
  }

  async function sendNow({ id }: QueuedConversationInput) {
    const content = await withdraw(id);
    if (content) await resend(content, "steer");
  }

  function dismiss(row: Draft) {
    store.change((current) => ({
      ...current,
      detached: current.detached?.filter((item) => item !== row),
    }));
    showToast("Draft removed", undefined, {
      action: {
        label: "Undo",
        run: () =>
          store.change((current) => ({
            ...current,
            detached: [...(current.detached ?? []), row],
          })),
      },
    });
  }

  function actions(item: TrayItem, index: number) {
    const pending = "id" in item;
    const editLabel = t(pending ? "Edit queued message" : "Edit draft");
    const removeLabel = t(pending ? "Remove queued message" : "Remove draft");
    return (
      <>
        {pending && item.mode === "followUp" && (
          <button
            type="button"
            className="icon"
            aria-label={t("Send now")}
            title={t("Send now")}
            disabled={locked}
            onClick={() => void sendNow(item)}
          >
            <ArrowUp />
          </button>
        )}
        <button
          type="button"
          className="icon"
          aria-label={editLabel}
          title={editLabel}
          disabled={locked || !!draft.paused}
          onClick={() => {
            if (pending) return void edit(item);
            store.swap((current) => editQueuedDraft(current, index));
            textarea.current?.focus({ preventScroll: true });
          }}
        >
          <Pencil />
        </button>
        <button
          type="button"
          className="icon"
          aria-label={removeLabel}
          title={removeLabel}
          disabled={locked}
          onClick={() => (pending ? void remove(item) : dismiss(item))}
        >
          <X />
        </button>
      </>
    );
  }

  function row(item: TrayItem, index: number) {
    const pending = "id" in item;
    const id = pending ? item.id : item;
    const timing = pending
      ? t(item.mode === "followUp" ? "After this turn" : "Next step")
      : t("Draft");
    const text = pending
      ? queuedRowText(item, t("Attachment"))
      : item.text || item.annotations?.[0]?.excerpt || t("Attachment");
    const files = pending ? queuedAttachments(item) : item.attachments.length;
    return (
      <li key={pending ? item.id : index}>
        <span className="queue-tray-timing">{timing}</span>
        <button
          type="button"
          className="queue-tray-text"
          aria-expanded={expanded === id}
          onClick={() => setExpanded(expanded === id ? undefined : id)}
        >
          {text}
        </button>
        {files > 0 && (
          <span className="queue-tray-files" title={t("{count} attachments", { count: files })}>
            <Paperclip aria-label={t("Attachment")} />
            {files}
          </span>
        )}
        <div className="queue-actions">
          {(!pending || !multiple || open) && actions(item, index)}
          {pending && multiple && index === 0 && (
            <button
              type="button"
              className="queue-more"
              aria-expanded={open}
              aria-label={open ? t("Collapse") : undefined}
              title={open ? t("Collapse") : undefined}
              onClick={() => setOpen(!open)}
            >
              {!open && t("{count} more", { count: queued.length - 1 })}
              {open ? <ChevronDown /> : <ChevronUp />}
            </button>
          )}
        </div>
      </li>
    );
  }

  return (
    <div className="composer-queue">
      <div className="queue-tray">
        {queued.length > 0 && (
          <ul aria-label={t("Pending messages")}>{queueView(queued, open).map(row)}</ul>
        )}
        {detached.length > 0 && <ul aria-label={t("Draft")}>{detached.map(row)}</ul>}
      </div>
    </div>
  );
}
