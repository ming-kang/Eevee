import type { InboxItem, TicketSummary } from "@eevee/protocol";
import { plainText } from "./markdown-text.ts";

const SUBJECT_CHARACTERS = 160;

export type InboxIndexGroups = {
  readonly waiting: readonly InboxItem[];
  readonly attention: readonly InboxItem[];
  readonly resolved: readonly InboxItem[];
};

export function groupInboxItems(items: readonly InboxItem[]): InboxIndexGroups {
  const waiting: InboxItem[] = [];
  const attention: InboxItem[] = [];
  const resolved: InboxItem[] = [];
  for (const item of items) {
    if (item.status !== "pending") resolved.push(item);
    else if (item.kind === "failure") attention.push(item);
    else waiting.push(item);
  }
  return { waiting, attention, resolved };
}

export function inboxSubject(item: InboxItem): string {
  const source =
    item.payload.kind === "question"
      ? item.payload.items[0]?.question
      : item.payload.kind === "review"
        ? item.payload.summary
        : item.payload.message;
  const subject = plainText(source ?? "") || "—";
  const characters = Array.from(subject);
  return characters.length <= SUBJECT_CHARACTERS
    ? subject
    : `${characters
        .slice(0, SUBJECT_CHARACTERS - 1)
        .join("")
        .trimEnd()}…`;
}

export function inboxReviewRun(item: InboxItem) {
  return item.payload.kind === "review" ? item.payload.reportRun : undefined;
}

export function inboxTicket(
  item: InboxItem,
  tickets: readonly TicketSummary[],
): TicketSummary | undefined {
  return item.ticketId === undefined
    ? undefined
    : tickets.find((ticket) => ticket.id === item.ticketId);
}
