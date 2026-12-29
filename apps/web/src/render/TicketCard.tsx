import {
  type ProjectId,
  summarizeTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useLocale } from "../i18n.ts";
import { useProject } from "../store/projects-store.ts";
import { useTicket } from "../store/ticket-store.ts";
import { labels } from "./labels.ts";
import { MarkdownLink } from "./MarkdownLink.tsx";
import { useVisible } from "./use-visible.ts";

export function useHistoricalTicket(projectId: ProjectId, ticketId: TicketId, active: boolean) {
  const { ticket, error } = useTicket(projectId, ticketId, { active });
  return useMemo<TicketSummary | null | undefined>(
    () => (error ? null : ticket ? summarizeTicket(ticket) : undefined),
    [ticket, error],
  );
}

export function TicketCard({
  projectId,
  ticketId,
  children,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  children?: ReactNode;
}) {
  const { ref, visible } = useVisible<HTMLSpanElement>();
  const t = labels[useLocale()];
  const snapshot = useProject(projectId, { active: visible });
  const current = snapshot.tickets.find((ticket) => ticket.id === ticketId);
  const older = useHistoricalTicket(projectId, ticketId, visible && !!snapshot.history && !current);
  const ticket = current ?? (snapshot.history ? older : undefined);
  const waiting = snapshot.questions.some((q) => q.ticketId === ticketId && q.status === "pending");
  const pending =
    !ticket &&
    (snapshot.seq === undefined || (!!snapshot.history && older === undefined)) &&
    !snapshot.error &&
    !snapshot.removed;
  const status = ticket?.closedAt !== undefined ? t.closed : waiting ? t.waiting : t.open;
  return (
    <span className="md-ticket" ref={ref} aria-busy={pending}>
      <MarkdownLink projectId={projectId} href={`eevee:${ticketId}`}>
        <span className="md-ticket-heading">
          <span>{ticketId}</span>
          <strong>{children ?? ticket?.title ?? (pending ? "…" : t.missing)}</strong>
          {ticket && <span>{status}</span>}
          <ChevronRight size={14} aria-hidden="true" />
        </span>
        {children && ticket?.title ? (
          <span className="md-ticket-summary">{ticket.title}</span>
        ) : (
          ticket?.preview && <span className="md-ticket-summary">{ticket.preview}</span>
        )}
      </MarkdownLink>
    </span>
  );
}
