import {
  type ConversationViewPayload,
  type ModelChoice,
  parseConversationView,
  type Ticket,
} from "@eevee/protocol";
import { Clock } from "lucide-react";
import { useRef } from "react";
import { api } from "./api.ts";
import { pendingUserInputs, queuedRowText } from "./composer-queue.ts";
import { hasDraft, newWorkerDraftKey, ticketDraftKey, workerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { type ComposerTarget, MessageComposer } from "./message-composer.tsx";
import { ErrorLine } from "./ui.tsx";
import { useDraft } from "./use-draft.ts";
import {
  ensureTicketMessageSent,
  routerTicketMessage,
  type TicketRecipient,
  ticketWorkerTarget,
  workerSendBlock,
} from "./worker-targets.ts";

function draftKey(projectId: string, ticketId: string, recipient: TicketRecipient) {
  switch (recipient.kind) {
    case "router":
      return ticketDraftKey(projectId, ticketId);
    case "new":
      return newWorkerDraftKey(projectId, ticketId);
    case "worker":
      return workerDraftKey(projectId, ticketId, recipient.conversationId);
  }
}

export function TicketComposer({
  projectId,
  ticket,
  recipient,
  view,
  fallbackModel,
  inactive,
  onCreated,
}: {
  projectId: string;
  ticket: Ticket;
  recipient: TicketRecipient;
  view?: ConversationViewPayload;
  fallbackModel?: ModelChoice;
  inactive: boolean;
  onCreated?: (conversationId: number) => void;
}) {
  const { t } = useI18n();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const input = useDraft(draftKey(projectId, ticket.id, recipient));
  const block = workerSendBlock(ticket, recipient);
  const queued = pendingUserInputs(parseConversationView(view).queuedInputs);
  if (block === "worker-ended" && !hasDraft(input.draft) && !input.error) return null;

  function destination(): ComposerTarget {
    if (recipient.kind === "router")
      return {
        name: "ticket-router",
        group: "Router composer",
        label: "Message Router",
        placeholder: "Message Router about this ticket…",
        sendLabel: "Send to Router",
        send: (message) =>
          api.sendRouterMessage(projectId, routerTicketMessage(ticket.id, message)),
      };
    const start = recipient.kind === "new";
    return {
      name: start ? "new-worker" : `worker-${recipient.conversationId}`,
      group: "Worker composer",
      label: "Message Worker",
      placeholder: start ? "Instructions for a new Worker…" : "Message Worker…",
      sendLabel: start ? "Start Worker" : "Send to Worker",
      send: async ({ text = "", ...options }) => {
        const target = ticketWorkerTarget(recipient, text, ticket.profile);
        if (target.kind === "start" && (!target.title || !text.trim()))
          throw new Error(t("New Worker instructions are required."));
        const sent = await api.sendTicket(projectId, ticket.id, {
          content: text,
          ...options,
          target,
        });
        ensureTicketMessageSent(
          sent,
          (reportId) =>
            new Error(
              t(
                "This Worker already submitted {reportId}. Your message was not sent; the draft is kept. Switch to New Worker to continue.",
                { reportId },
              ),
            ),
        );
        if (start) onCreated?.(sent.conversationId);
        return sent;
      },
      ...(!start && {
        compact: (request) =>
          api.compactTicket(projectId, ticket.id, recipient.conversationId, request),
      }),
    };
  }

  const target = destination();
  return (
    <>
      {recipient.kind === "new" && (
        <p className="worker-new-hint">
          {t(
            "The first line becomes this Worker's title. The full message is the initial instruction.",
          )}
        </p>
      )}
      {block === "missing" && (
        <ErrorLine message={t("Selected Worker is unavailable. Its draft was not reassigned.")} />
      )}
      {block === "worker-ended" && !input.error && (
        <p className="worker-new-hint" role="status">
          {t("This Worker has ended. Switch to New Worker to continue.")}
        </p>
      )}
      <label className="ticket-recipient" htmlFor={`${target.name}Message`}>
        {recipient.kind === "router"
          ? t("Message Router")
          : recipient.kind === "new"
            ? t("New Worker")
            : t("Message Worker {id}", { id: recipient.conversationId })}
      </label>
      <MessageComposer
        projectId={projectId}
        hidden={inactive}
        textarea={textarea}
        input={input}
        view={view}
        fallbackModel={fallbackModel}
        disabled={inactive || block !== undefined}
        blockReason={
          block === "missing"
            ? "Selected Worker is unavailable."
            : block === "ticket-stopping"
              ? "Ticket is stopping."
              : block === "worker-stopping"
                ? "Selected Worker is stopping."
                : block === "worker-ended"
                  ? "This Worker has ended. Switch to New Worker to continue."
                  : undefined
        }
        target={target}
      >
        {queued.length > 0 && (
          <ul
            className="composer-queue queue-tray worker-queue"
            aria-label={t("Pending messages")}
            aria-live="polite"
          >
            {queued.map((row) => (
              <li key={row.id}>
                <Clock aria-hidden="true" />
                <span className="queue-tray-text">{queuedRowText(row, t("Attachment"))}</span>
              </li>
            ))}
          </ul>
        )}
      </MessageComposer>
    </>
  );
}
