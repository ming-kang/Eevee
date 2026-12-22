import type { InputMode, QueuedConversationInput } from "@eevee/protocol";
import { ArrowUp, ChevronRight, Clock, Paperclip, Pencil, X } from "lucide-react";
import { type RefObject, useState } from "react";
import { queuedAttachments, queuedRowText } from "./composer-queue.ts";
import {
  draftMessage,
  editQueuedDraft,
  emptyDraft,
  leaveDraft,
  type QueuedContent,
  restoreInputs,
} from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { showToast } from "./toast.tsx";
import type { useDraft } from "./use-draft.ts";

export function QueueTray({
  queued,
  input,
  locked,
  replacing,
  textarea,
  withdraw,
  resend,
}: {
  queued: readonly QueuedConversationInput[];
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  replacing: boolean;
  textarea: RefObject<HTMLTextAreaElement | null>;
  withdraw: (id: number) => Promise<QueuedContent | undefined>;
  resend: (content: QueuedContent, mode: InputMode) => Promise<void>;
}) {
  const { t } = useI18n();
  const { draft, store } = input;
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<string>();
  const editing = !!draft.paused;
  const detached = draft.detached ?? [];
  if (!queued.length && !detached.length && !editing) return null;

  const label = [
    queued.length ? t("{count} queued messages", { count: queued.length }) : "",
    detached.length ? t("{count} unsent", { count: detached.length }) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  async function edit({ id, mode }: QueuedConversationInput) {
    if (locked || editing) return;
    const content = await withdraw(id);
    if (!content) return;
    store.swap((current) => editQueuedDraft(current, restoreInputs(emptyDraft(), [content]), mode));
    textarea.current?.focus();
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

  function cancelEdit() {
    const { withdrawn, replaces } = draft;
    store.swap((current) => leaveDraft(current, !withdrawn && replaces === undefined));
    if (withdrawn) void resend(draftMessage(withdrawn.content), withdrawn.mode);
    textarea.current?.focus();
  }

  const text = (key: string, value: string) => (
    <button
      type="button"
      className="queue-tray-text"
      aria-expanded={expanded === key}
      title={expanded === key ? undefined : value}
      onClick={() => setExpanded(expanded === key ? undefined : key)}
    >
      {value}
    </button>
  );

  return (
    <section className="composer-queue queue-tray" aria-label={t("Pending messages")}>
      {label && (
        <button
          type="button"
          className="queue-tray-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ChevronRight className={open ? "rotate-90" : undefined} aria-hidden="true" />
          <Clock aria-hidden="true" />
          <span>{label}</span>
        </button>
      )}
      {open && label && (
        <ul>
          {queued.map((item) => {
            const later = item.mode === "followUp";
            const files = queuedAttachments(item);
            return (
              <li key={item.id}>
                <span
                  className="queue-tray-timing"
                  title={t(
                    later ? "Delivered when this turn ends" : "Delivered at the Router’s next step",
                  )}
                >
                  {t(later ? "After this turn" : "Next step")}
                </span>
                {text(`${item.id}`, queuedRowText(item, t("Attachment")))}
                {files > 0 && (
                  <span
                    className="queue-tray-files"
                    title={t("{count} attachments", { count: files })}
                  >
                    <Paperclip aria-hidden="true" />
                    {files}
                    <span className="sr-only">{t("{count} attachments", { count: files })}</span>
                  </span>
                )}
                {later && (
                  <button
                    type="button"
                    className="icon queue-tray-action"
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
                  className="icon queue-tray-action"
                  aria-label={t("Edit queued message")}
                  title={t("Edit queued message")}
                  disabled={locked || editing}
                  onClick={() => void edit(item)}
                >
                  <Pencil />
                </button>
                <button
                  type="button"
                  className="icon queue-tray-action"
                  aria-label={t("Remove queued message")}
                  title={t("Remove queued message")}
                  disabled={locked}
                  onClick={() => void remove(item)}
                >
                  <X />
                </button>
              </li>
            );
          })}
          {detached.map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: detached rows are plain drafts without ids.
            <li key={`detached:${index}`}>
              <span className="queue-tray-timing">{t("Draft")}</span>
              {text(
                `detached:${index}`,
                row.text || row.annotations?.[0]?.excerpt || t("Attachment"),
              )}
              <button
                type="button"
                className="icon queue-tray-action"
                aria-label={t("Edit draft")}
                title={t("Edit draft")}
                disabled={locked || editing}
                onClick={() => {
                  store.swap((current) => editQueuedDraft(current, index));
                  textarea.current?.focus();
                }}
              >
                <Pencil />
              </button>
              <button
                type="button"
                className="icon queue-tray-action"
                aria-label={t("Dismiss")}
                title={t("Dismiss")}
                disabled={locked}
                onClick={() => {
                  store.change((current) => ({
                    ...current,
                    detached: current.detached?.filter((_, i) => i !== index),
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
                }}
              >
                <X />
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <div className="queue-editing">
          <span role="status">
            {t(
              replacing
                ? "Editing your last message. Sending replaces it and the reply."
                : draft.replaces !== undefined
                  ? "The conversation has moved on, so this will be sent as a new message."
                  : draft.withdrawn
                    ? "Editing a queued message"
                    : "Editing a draft",
            )}
          </span>
          <button type="button" className="button" disabled={locked} onClick={cancelEdit}>
            {t("Cancel edit")}
          </button>
        </div>
      )}
    </section>
  );
}
