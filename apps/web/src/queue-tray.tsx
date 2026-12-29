import type { ProjectId, QueuedConversationInput } from "@eevee/protocol";
import { ArrowUp, ChevronDown, ChevronUp, Paperclip, Pencil, X } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { api, type useAction, useQuery } from "./api.ts";
import { queuedRowText, queueView } from "./composer-queue.ts";
import { onReconnect } from "./connection.ts";
import { draftMessage, editQueuedDraft, type QueuedContent } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";

type TrayItem = QueuedConversationInput | QueuedContent;

export function QueueTray({
  projectId,
  queued,
  input,
  locked,
  hidden,
  textarea,
  run,
}: {
  projectId: ProjectId;
  queued: readonly QueuedConversationInput[];
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  hidden: boolean;
  textarea: RefObject<HTMLTextAreaElement | null>;
  run: ReturnType<typeof useAction>["run"];
}) {
  const { t } = useI18n();
  const { draft, store } = input;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<number>();
  const [revision, refresh] = useState(0);
  const withdrawnId = draft.withdrawn?.id;
  const prevWithdrawnId = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (prevWithdrawnId.current !== withdrawnId) {
      prevWithdrawnId.current = withdrawnId;
      refresh((n) => n + 1);
    }
  }, [withdrawnId]);
  useEffect(() => {
    const reload = () => refresh((n) => n + 1);
    const unsubscribe = onReconnect(reload);
    window.addEventListener("focus", reload);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", reload);
    };
  }, []);
  const load = useCallback(
    (signal: AbortSignal) => api.listRouterReturns(projectId, signal),
    [projectId],
  );
  const { data, error } = useQuery(load, revision, !hidden && !locked);
  const detached = data?.restored.filter((row) => row.id !== draft.withdrawn?.id) ?? [];
  const multiple = queued.length > 1;
  if (!multiple && open) setOpen(false);
  if (!queued.length && !detached.length && !error) return null;

  function edit(item: TrayItem, immediate = false) {
    if (locked || draft.paused) return;
    const generation = store.generation();
    void run(async () => {
      const pending = "mode" in item;
      const content = pending
        ? (await api.withdrawRouterInput(projectId, item.id)).restored.find(
            ({ id }) => id === item.id,
          )
        : item;
      if (
        !content ||
        store.generation() !== generation ||
        store.snapshot().busy ||
        store.snapshot().draft.paused
      )
        return;
      store.swap((current) =>
        editQueuedDraft(current, content, pending && !immediate ? item.mode : "steer"),
      );
      if (immediate) {
        await store.send((submitted) => api.sendRouterMessage(projectId, draftMessage(submitted)));
      } else {
        textarea.current?.focus({ preventScroll: true });
      }
    });
  }

  function remove(item: TrayItem) {
    if (locked) return;
    void run(async () => {
      if ("mode" in item) await api.withdrawRouterInput(projectId, item.id);
      else {
        await api.dismissRouterReturn(projectId, item.id);
        refresh((n) => n + 1);
      }
    });
  }

  function actions(item: TrayItem) {
    const pending = "mode" in item;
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
            disabled={locked || !!draft.paused}
            onClick={() => edit(item, true)}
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
          onClick={() => edit(item)}
        >
          <Pencil />
        </button>
        <button
          type="button"
          className="icon"
          aria-label={removeLabel}
          title={removeLabel}
          disabled={locked}
          onClick={() => remove(item)}
        >
          <X />
        </button>
      </>
    );
  }

  function row(item: TrayItem, index: number) {
    const pending = "mode" in item;
    const id = item.id;
    const timing = pending
      ? t(item.mode === "followUp" ? "After this turn" : "Next step")
      : t("Returned");
    const text = queuedRowText(item, t("Attachment"));
    const files = pending ? (item.attachmentCount ?? 0) : (item.attachments?.length ?? 0);
    return (
      <li key={item.id}>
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
          {(!pending || !multiple || open) && actions(item)}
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
      <ErrorLine message={error} />
      <div className="queue-tray">
        {queued.length > 0 && (
          <ul aria-label={t("Pending messages")}>{queueView(queued, open).map(row)}</ul>
        )}
        {detached.length > 0 && <ul aria-label={t("Returned")}>{detached.map(row)}</ul>}
      </div>
    </div>
  );
}
