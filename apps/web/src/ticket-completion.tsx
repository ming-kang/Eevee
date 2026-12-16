import { formatReportId, MAX_ACCEPTANCE_RUNS, type Ticket } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TICKET_STATUS_LABELS } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useNow } from "./project-events.tsx";
import {
  type CompletionBasis,
  type CompletionEvidence,
  completionConflict,
  completionEvidence,
  completionPayload,
  completionRequiresRecheck,
  defaultCompletionRuns,
  hasDelivery,
  loadCompletionResults,
  unresolvedAssignments,
} from "./ticket-completion-core.ts";
import { TicketResultDisclosure } from "./ticket-results.tsx";
import { Dialog, ErrorLine } from "./ui.tsx";

function CompletionContext({ ticket }: { ticket: Ticket }) {
  const { t } = useI18n();
  const pending = ticket.todos.filter((todo) => !todo.done);
  return (
    <div className="ticket-completion-context">
      <details>
        <summary>
          {ticket.title} · {t("Requirements v{version}", { version: ticket.specVersion })}
        </summary>
        {ticket.body && <Markdown source={ticket.body} />}
        {ticket.todos.map((todo) => (
          <p key={todo.id}>
            {todo.done ? "✓" : "○"} {todo.text}
          </p>
        ))}
      </details>
      {!!pending.length && (
        <p className="requirements-note">
          {t("Unchecked to-dos: {count}", { count: pending.length })}
        </p>
      )}
      {unresolvedAssignments(ticket).map((worker) => (
        <p key={worker.n} className="requirements-note">
          {t(TICKET_STATUS_LABELS[worker.status])} · {worker.title}
        </p>
      ))}
    </div>
  );
}

function ReportChoices({
  basis,
  evidence,
  selected,
  toggle,
  disabled,
}: {
  basis: CompletionBasis;
  evidence: CompletionEvidence[];
  selected: ReadonlySet<number>;
  toggle: (run: number) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const now = useNow(30_000);
  return (
    <ul className="ticket-completion-evidence">
      {evidence.map((item) => (
        <li key={item.run}>
          <label className="ticket-completion-choice">
            <input
              type="checkbox"
              checked={selected.has(item.run)}
              disabled={disabled}
              onChange={() => toggle(item.run)}
            />
            <span className="ticket-completion-evidence-body">
              <span className="ticket-completion-evidence-meta">
                <span>{t("Run {run}", { run: item.run })}</span>
                <span>
                  {item.workerTitle ?? t("Worker")} · #{item.conversationId}
                </span>
                {item.staleRequirements && (
                  <span className="requirements-note">
                    {item.specVersion === undefined
                      ? t("Earlier requirements")
                      : t("Based on earlier requirements (v{version})", {
                          version: item.specVersion,
                        })}
                  </span>
                )}
              </span>
              <span className="ticket-completion-preview">
                {item.preview || t("No report preview")}
              </span>
            </span>
          </label>
          <TicketResultDisclosure
            projectId={basis.projectId}
            ticketId={basis.ticketId}
            run={item.run}
            label={`${formatReportId(item.run)} · ${t("View full report")}`}
            at={item.at}
            now={now}
            currentSpecVersion={basis.specVersion}
          />
        </li>
      ))}
    </ul>
  );
}

export function TicketCompletionDialog({
  basis,
  onClose,
}: {
  basis: CompletionBasis;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { projectId, ticketId } = basis;
  const [attempt, setAttempt] = useState(0);
  const [changed, setChanged] = useState(false);
  const [selection, setSelection] = useState<number[]>();
  const [rechecked, setRechecked] = useState(false);
  const action = useAction();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const { ticket } = await api.getTicketOverview(projectId, ticketId, signal);
      if (completionConflict(ticket, basis)) return null;
      const results = await loadCompletionResults(
        (query) => api.listTicketResults(projectId, ticketId, { ...query, signal }),
        ticket.closedThrough ?? 0,
      );
      return {
        ticket,
        evidence: completionEvidence(results, ticket),
        delivered: hasDelivery(results, ticket),
      };
    },
    [basis, projectId, ticketId],
  );
  const { data, error } = useQuery(load, attempt);
  const evidence = data?.evidence;
  const delivered = data?.delivered ?? false;
  const selected = selection ?? defaultCompletionRuns(evidence ?? []);
  const payload =
    evidence && completionPayload(evidence, selected, rechecked, basis.revision, delivered);
  const close = () => {
    if (!action.busy) onClose();
  };
  function toggle(run: number) {
    setSelection(selected.includes(run) ? selected.filter((n) => n !== run) : [...selected, run]);
    setRechecked(false);
  }
  function submit() {
    if (action.busy || !payload) return;
    void action.run(async () => {
      try {
        await api.updateTicket(projectId, ticketId, payload);
        onClose();
      } catch (cause) {
        if (cause instanceof EeveeApiError && cause.status === 409) setChanged(true);
        else throw cause;
      }
    });
  }
  return (
    <Dialog title={t("Mark ticket done")} onClose={close} className="ticket-completion-dialog">
      {changed || data === null ? (
        <p className="ticket-completion-status">{t("This ticket changed. Close and try again.")}</p>
      ) : error ? (
        <>
          <ErrorLine message={error} />
          <div className="dialog-actions">
            <button type="button" className="button" onClick={close}>
              {t("Cancel")}
            </button>
            <button type="button" className="button" onClick={() => setAttempt((n) => n + 1)}>
              {t("Retry")}
            </button>
          </div>
        </>
      ) : !data || !evidence ? (
        <p className="ticket-completion-status" role="status">
          {t("Loading reports…")}
        </p>
      ) : (
        <>
          <CompletionContext ticket={data.ticket} />
          <p className="ticket-completion-status">
            {t(
              evidence.length
                ? "Select Router-approved reports as acceptance evidence."
                : delivered
                  ? "At least one report must pass Router review before you can accept this ticket."
                  : "No accepted report. Mark this ticket done manually?",
            )}
          </p>
          {evidence.length > 0 && (
            <ReportChoices
              basis={basis}
              evidence={evidence}
              selected={new Set(selected)}
              toggle={toggle}
              disabled={action.busy}
            />
          )}
          {completionRequiresRecheck(evidence, selected) && (
            <label className="ticket-completion-recheck">
              <input
                type="checkbox"
                checked={rechecked}
                disabled={action.busy}
                onChange={(event) => setRechecked(event.target.checked)}
              />
              <span>{t("I checked the earlier reports against the current requirements.")}</span>
            </label>
          )}
          <ErrorLine
            message={
              selected.length > MAX_ACCEPTANCE_RUNS
                ? t("Select at most {count} reports.", { count: MAX_ACCEPTANCE_RUNS })
                : action.error
            }
          />
          <div className="dialog-actions">
            <button type="button" className="button" onClick={close} disabled={action.busy}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="primary"
              aria-busy={action.busy || undefined}
              disabled={action.busy || !payload}
              onClick={submit}
            >
              {action.busy
                ? t("Marking done…")
                : delivered && !evidence.length
                  ? t("Approved report required")
                  : t(evidence.length ? "Accept and mark done" : "Mark ticket done")}
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
