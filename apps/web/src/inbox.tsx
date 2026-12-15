import type { InboxItem } from "@eevee/protocol";
import { memo, useEffect, useMemo } from "react";
import type { TicketNoticeResolver } from "./conversation.tsx";
import { InboxDecision } from "./inbox-decision.tsx";
import { resolvedNotice } from "./inbox-notice.ts";
import { clearInboxDraft } from "./inbox-question.ts";
import { InboxReplyNotice } from "./inbox-reply-notice.tsx";
import { inboxRows, missingDecision } from "./inbox-transcript.ts";
import type { Decision, TranscriptItem } from "./transcript.ts";

export function useInboxRows(
  rows: { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] },
  inbox?: readonly InboxItem[],
  selectedId?: string,
) {
  const index = useMemo(() => new Map(inbox?.map((item) => [item.id, item])), [inbox]);
  const prefix = useMemo(() => inboxRows(rows.prefix, index), [rows.prefix, index]);
  const tail = useMemo(
    () => inboxRows(rows.tail, index, prefix.seen),
    [rows.tail, index, prefix.seen],
  );
  const fallback = missingDecision(index, tail.seen, selectedId);
  return { prefix: prefix.rows, tail: tail.rows, fallback };
}

export const InboxTurn = memo(function InboxTurn({
  projectId,
  row,
  reveal,
  tickets,
  flashing,
  match,
}: {
  projectId: string;
  row: Decision;
  reveal?: object;
  tickets?: TicketNoticeResolver;
  flashing: boolean;
  match: boolean;
}) {
  const { item } = row;
  const { ticketId } = item;
  const openTicket =
    ticketId && tickets?.labelFor(ticketId) ? () => tickets.open(ticketId) : undefined;
  useEffect(() => {
    if (item.status !== "pending") clearInboxDraft(projectId, item.id);
  }, [projectId, item.id, item.status]);
  return (
    <div
      className="inbox-turn"
      data-transcript-key={row.key}
      data-flash={flashing || undefined}
      data-match={match || undefined}
      tabIndex={-1}
    >
      {item.status === "pending" ? (
        <InboxDecision projectId={projectId} item={item} openTicket={openTicket} reveal={reveal} />
      ) : (
        <InboxReplyNotice
          notice={resolvedNotice(item)}
          openTicket={openTicket}
          reveal={reveal || match}
        />
      )}
    </div>
  );
});
