import type { Ticket, WorkerId } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { type TicketPanel, WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { ConfirmDialog, Empty, ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";

export function TicketWorkers({
  projectId,
  ticket,
  current,
  open,
  result,
  onClosed,
}: {
  projectId: import("@eevee/protocol").ProjectId;
  ticket: Ticket;
  current?: WorkerId;
  open: (panel: TicketPanel) => void;
  result: (workerId: WorkerId) => void;
  onClosed?: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [closing, setClosing] = useState<(typeof ticket.workers)[number]>();
  if (!ticket.workers.length) return <Empty>{t("No Workers yet.")}</Empty>;
  return (
    <>
      <ErrorLine message={action.error} />
      <ul className="ticket-workers">
        {ticket.workers.toReversed().map((worker) => {
          const state = workerActivityState(worker);
          const note = worker.failure ? failureSummary(worker.failure, t) : worker.reply?.summary;
          return (
            <li key={worker.id} data-status={state}>
              <button
                type="button"
                aria-current={worker.id === current || undefined}
                onClick={() => open({ kind: "run", workerId: worker.id })}
              >
                <span className="ticket-worker-name">{workerDisplayName(worker)}</span>
                <span className="ticket-status" data-status={state}>
                  {t(WORKER_ACTIVITY_LABELS[state])}
                </span>
                <ChevronRight />
                {state === "running" && (
                  <span className="ticket-worker-note">
                    {t("Started")} <RelativeTime at={worker.startedAt} />
                  </span>
                )}
                {note && <span className="ticket-worker-note">{note}</span>}
              </button>
              <div className="ticket-worker-actions">
                {worker.reply && (
                  <button type="button" onClick={() => result(worker.id)}>
                    <span className="ticket-worker-summary">
                      {worker.reply.summary || t("Latest reply")}
                    </span>
                    <ChevronRight />
                  </button>
                )}
                {worker.closedAt === undefined && (
                  <button
                    type="button"
                    className="button"
                    disabled={action.busy}
                    onClick={() => setClosing(worker)}
                  >
                    {t("Close")}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {closing && (
        <ConfirmDialog
          title={t("Close {name}?", { name: workerDisplayName(closing) })}
          message={t("A closed Worker can’t be reopened.")}
          confirm={t("Close")}
          onClose={() => setClosing(undefined)}
          onConfirm={() => {
            const workerId = closing.id;
            setClosing(undefined);
            void action.run(async () => {
              await api.closeWorker(projectId, ticket.id, workerId);
              onClosed?.();
            });
          }}
        />
      )}
    </>
  );
}
