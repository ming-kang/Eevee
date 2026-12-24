import { isWorking, replySummary, type Ticket, type WorkerId } from "@eevee/protocol";
import { ChevronRight, FileText } from "lucide-react";
import { type TicketPanel, WORKER_STATUS_LABELS } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { Empty } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";

export function TicketWorkers({
  ticket,
  current,
  open,
  report,
}: {
  ticket: Ticket;
  current?: WorkerId;
  open: (panel: TicketPanel) => void;
  report: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  if (!ticket.workers.length) return <Empty>{t("No Workers yet.")}</Empty>;
  return (
    <ul className="ticket-workers">
      {ticket.workers.toReversed().map((worker) => {
        const working = isWorking(worker);
        const description = worker.reply?.description;
        const note = worker.failure
          ? failureSummary(worker.failure, t)
          : working
            ? worker.progress
            : description === undefined && replySummary(worker);
        return (
          <li key={worker.id} data-status={worker.status}>
            <button
              type="button"
              aria-current={worker.id === current || undefined}
              onClick={() => open({ kind: "run", workerId: worker.id })}
            >
              <span className="ticket-worker-name">{workerDisplayName(worker)}</span>
              <span className="ticket-status" data-status={worker.status}>
                {t(WORKER_STATUS_LABELS[worker.status])}
              </span>
              <ChevronRight />
              {working && (
                <span className="ticket-worker-note">
                  {t("Started")} <RelativeTime at={worker.startedAt} />
                </span>
              )}
              {note && <span className="ticket-worker-note">{note}</span>}
            </button>
            {description !== undefined && (
              <button type="button" onClick={() => report(worker.id)}>
                <FileText role="img" aria-label={t("Report")} />
                <span className="ticket-worker-summary">{description}</span>
                <ChevronRight />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
