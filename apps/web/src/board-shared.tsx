import type { Ticket, Worker } from "@eevee/protocol";
import { CheckCircle2, Circle } from "lucide-react";
import { api, type useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";

export function WorkerStatus({ worker }: { worker: Worker }) {
  const { t } = useI18n();
  return (
    <span className="status" data-status={worker.status}>
      <span className="ev-dot" aria-hidden="true" />
      {t(worker.status)}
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
  const done = ticket.status === "done";
  const label = t(done ? "Reopen ticket" : "Mark ticket done");
  return (
    <button
      type="button"
      className="icon ticket-toggle"
      data-status={ticket.status}
      aria-label={label}
      title={label}
      disabled={action.busy}
      onClick={() =>
        void action.run(async () => {
          await api.updateTicket(projectId, ticket.id, { status: done ? "open" : "done" });
        })
      }
    >
      {done ? <CheckCircle2 /> : <Circle />}
    </button>
  );
}
