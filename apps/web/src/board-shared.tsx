import type { TicketSummary } from "@eevee/protocol";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  LoaderCircle,
  type LucideIcon,
} from "lucide-react";
import { api, type useAction } from "./api.ts";
import { isClosedTicket, TICKET_STATUS_LABELS } from "./board.ts";
import { useI18n } from "./i18n.tsx";

const statusIcons = {
  draft: CircleDashed,
  running: LoaderCircle,
  stopping: LoaderCircle,
  review: CircleDot,
  blocked: CircleAlert,
  stopped: CircleSlash,
  failed: CircleX,
  done: CircleCheck,
} satisfies Record<TicketSummary["status"], LucideIcon>;

export function TicketStatus({ status }: { status: TicketSummary["status"] }) {
  const { t } = useI18n();
  return (
    <span className="ticket-status" data-status={status}>
      {t(TICKET_STATUS_LABELS[status])}
    </span>
  );
}

export function TicketToggle({
  ticket,
  projectId,
  action,
}: {
  ticket: TicketSummary;
  projectId: string;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  const closed = isClosedTicket(ticket);
  const label = t(closed ? "Ticket closed" : "Mark ticket done");
  const StatusIcon = statusIcons[ticket.status];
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
      <StatusIcon className="ticket-state" />
      {!closed && <CircleCheck className="ticket-done-hint" />}
    </button>
  );
}
