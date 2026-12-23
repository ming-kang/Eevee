import type { ProjectId, Ticket, WorkerId } from "@eevee/protocol";
import { ChevronRight, FileText } from "lucide-react";
import type { TicketPanel } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { resultReviewLabel, useTicketResultIndex } from "./ticket-results.tsx";
import { Empty } from "./ui.tsx";
import { workerDisplayName, workerHasReport, workerOutcome } from "./worker-targets.ts";

export function TicketWorkers({
  projectId,
  ticket,
  current,
  open,
  report,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  current?: WorkerId;
  open: (panel: TicketPanel) => void;
  report: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  const { results } = useTicketResultIndex(projectId, ticket.id);
  if (!ticket.workers.length) return <Empty>{t("No Workers yet.")}</Empty>;
  return (
    <ul className="ticket-workers">
      {ticket.workers
        .toSorted((left, right) => right.dispatchNo - left.dispatchNo)
        .map((worker) => {
          const result = results.find(({ workerId }) => workerId === worker.id);
          const note = worker.failure
            ? failureSummary(worker.failure, t)
            : worker.status === "running" && worker.progress;
          const outcome = workerOutcome(ticket, worker);
          const review = result?.accepted === undefined ? undefined : resultReviewLabel(result, t);
          return (
            <li key={worker.id} data-status={worker.status}>
              <button
                type="button"
                aria-current={worker.id === current || undefined}
                onClick={() => open({ kind: "run", workerId: worker.id })}
              >
                <span className="ticket-worker-name">{workerDisplayName(worker)}</span>
                <span className="ticket-status" data-status={review ? undefined : outcome.status}>
                  {review ?? t(outcome.label)}
                </span>
                <ChevronRight />
                {worker.status === "running" && (
                  <span className="ticket-worker-note">
                    {t("Started")} <RelativeTime at={worker.startedAt} />
                  </span>
                )}
                {note && <span className="ticket-worker-note">{note}</span>}
              </button>
              {workerHasReport(worker) && (
                <button type="button" onClick={() => report(worker.id)}>
                  <FileText role="img" aria-label={t("Report")} />
                  <span className="ticket-worker-summary">
                    {worker.reportSummary ?? t("Report")}
                  </span>
                  <ChevronRight />
                </button>
              )}
            </li>
          );
        })}
    </ul>
  );
}
