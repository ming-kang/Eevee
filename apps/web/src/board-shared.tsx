import type { Ticket } from "@eevee/protocol";
import { CheckCircle2, Circle, SquareTerminal } from "lucide-react";
import { api, type useAction } from "./api.ts";
import { isClosedTicket } from "./board.ts";
import { useI18n } from "./i18n.tsx";

export function TicketStatusChip({ status }: { status: Ticket["status"] }) {
  const { t } = useI18n();
  return (
    <span className="status" data-status={status}>
      <span className="ev-dot" aria-hidden="true" />
      {t(status)}
    </span>
  );
}

export function TicketTaskBadge({ ticket }: { ticket: Ticket }) {
  const { t } = useI18n();
  if (ticket.activeTasks === 0 && ticket.failedTasks === 0) return null;
  const failed = ticket.failedTasks > 0;
  return (
    <span className="ticket-tasks" data-failed={failed || undefined}>
      <SquareTerminal aria-hidden="true" />
      {failed
        ? t("{count} failed", { count: ticket.failedTasks })
        : t("{count} running", { count: ticket.activeTasks })}
    </span>
  );
}

export function TicketToggle({
  ticket,
  projectId,
  action,
}: {
  ticket: Ticket;
  projectId: string;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  const closed = isClosedTicket(ticket);
  const label = t(closed ? "Ticket closed" : "Mark ticket done");
  return (
    <button
      type="button"
      className="icon ticket-toggle"
      data-status={ticket.status}
      aria-label={label}
      title={label}
      disabled={action.busy || closed}
      onClick={() =>
        void action.run(async () => {
          await api.updateTicket(projectId, ticket.id, { status: "done" });
        })
      }
    >
      {closed ? <CheckCircle2 /> : <Circle />}
    </button>
  );
}
