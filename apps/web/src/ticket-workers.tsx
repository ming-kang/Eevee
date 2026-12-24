import {
  isReport,
  type ProjectId,
  type Ticket,
  type TicketWorker,
  type WorkerId,
} from "@eevee/protocol";
import { ChevronRight, FileText } from "lucide-react";
import type { TicketPanel } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { useTicketResultIndex } from "./ticket-results.tsx";
import { Empty } from "./ui.tsx";
import { workerDisplayName, workerOutcome, workerThreads } from "./worker-targets.ts";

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
  const savedReport = (worker: TicketWorker) =>
    results.find((result) => result.workerId === worker.id && isReport(result));
  return (
    <ul className="ticket-workers">
      {workerThreads(ticket.workers).map(({ latest: worker, earlier, continues }) => {
        const saved = savedReport(worker);
        const note = worker.failure
          ? failureSummary(worker.failure, t)
          : worker.status === "running"
            ? (worker.progress ?? worker.replySummary)
            : !saved && worker.replySummary;
        const outcome = workerOutcome(ticket, worker);
        return (
          <li key={worker.id} data-status={worker.status}>
            <button
              type="button"
              aria-current={worker.id === current || undefined}
              onClick={() => open({ kind: "run", workerId: worker.id })}
            >
              <span className="ticket-worker-name">{workerDisplayName(worker)}</span>
              <span className="ticket-status" data-status={outcome.status}>
                {t(outcome.label)}
              </span>
              <ChevronRight />
              {continues && (
                <span className="ticket-worker-note">
                  {t("Continues {worker}", { worker: workerDisplayName(continues) })}
                </span>
              )}
              {worker.status === "running" && (
                <span className="ticket-worker-note">
                  {t("Started")} <RelativeTime at={worker.startedAt} />
                </span>
              )}
              {note && <span className="ticket-worker-note">{note}</span>}
            </button>
            {saved && (
              <button
                type="button"
                className="ticket-worker-step"
                onClick={() => report(worker.id)}
              >
                <FileText role="img" aria-label={t("Report")} />
                <span className="ticket-worker-summary">{saved.description}</span>
                <ChevronRight />
              </button>
            )}
            {earlier.length > 0 && (
              <ol className="ticket-worker-earlier" aria-label={t("Earlier work")}>
                {earlier.map((step) => {
                  const done = savedReport(step);
                  const summary =
                    done?.description ??
                    [
                      t(workerOutcome(ticket, step).label),
                      step.failure ? failureSummary(step.failure, t) : step.replySummary,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                  return (
                    <li key={step.id}>
                      <button
                        type="button"
                        className="ticket-worker-step"
                        aria-current={step.id === current || undefined}
                        title={summary}
                        onClick={() =>
                          done ? report(step.id) : open({ kind: "run", workerId: step.id })
                        }
                      >
                        <span className="ticket-worker-step-id">{step.id}</span>
                        <span className="ticket-worker-summary">{summary}</span>
                        <ChevronRight />
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </li>
        );
      })}
    </ul>
  );
}
