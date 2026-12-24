import type { WorkspaceGitEntry } from "@eevee/protocol";
import {
  type ProjectId,
  type Ticket,
  type WorkerId,
  WorkerId as WorkerIdValue,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { createContext, useCallback, useContext, useState } from "react";
import { api, useQuery } from "./api.ts";
import { type TicketPanel, WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { absoluteTime } from "./project-events-core.ts";
import type { Quote } from "./quote.ts";
import { EventTime } from "./relative-time.tsx";
import { failureDetail, failureTitle } from "./run-feedback.ts";
import { replyRecord } from "./ticket-results-core.ts";
import { AssistantFooter } from "./transcript-work.tsx";
import { ErrorLine } from "./ui.tsx";

export const ReportActions = createContext<
  | {
      open: (panel: TicketPanel) => void;
      quote: Quote;
      result: (workerId: WorkerId) => void;
      file: (path: string, at: number, workerId: WorkerId) => void;
      change: (path: string, workerId: WorkerId) => WorkspaceGitEntry | undefined;
    }
  | undefined
>(undefined);

function ChangeCounts({ entry }: { entry: WorkspaceGitEntry | undefined }) {
  if (entry?.additions === undefined || entry.deletions === undefined) return null;
  return (
    <span className="pierre-diff-stat">
      <span data-added>+{entry.additions}</span> <span data-removed>−{entry.deletions}</span>
    </span>
  );
}

export function TicketResultLink({
  workerId,
  label,
  at,
}: {
  workerId: WorkerId;
  label: string;
  at: number;
}) {
  const actions = useContext(ReportActions);
  return (
    <button
      type="button"
      className="timeline-item ticket-disclosure"
      onClick={() => actions?.result(workerId)}
    >
      <ChevronRight aria-hidden="true" />
      <span className="timeline-label" title={label}>
        {label}
      </span>
      <EventTime className="timeline-time" at={at} />
    </button>
  );
}

export function TicketResultDetails({
  projectId,
  ticket,
  workerId,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  workerId: WorkerId;
}) {
  const { t, locale } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const actions = useContext(ReportActions);
  const ticketId = ticket.id;
  const load = useCallback(
    (signal: AbortSignal) => api.getWorkerResult(projectId, ticketId, workerId, signal),
    [projectId, ticketId, workerId],
  );
  const worker = ticket.workers.find(({ id }) => id === workerId);
  const at = worker?.reply ? worker.startedAt : (worker?.startedAt ?? 0);
  const { data: result, error } = useQuery(load, attempt + at, !!worker);
  const label = `${t("Result")} · ${workerId}`;
  if (!worker)
    return (
      <section className="ticket-result-detail" aria-label={label}>
        <p className="ticket-result-unavailable">{t("This result is unavailable.")}</p>
      </section>
    );
  const state = workerActivityState(worker);
  const { reply, failure } = worker;
  const record = replyRecord(worker);
  const text = result?.text;
  return (
    <section className="ticket-result-detail" aria-label={label} aria-busy={!result && !error}>
      <div className="ticket-result-meta">
        <span data-status={state}>{t(WORKER_ACTIVITY_LABELS[state])}</span>
        <time dateTime={new Date(at).toISOString()}>{absoluteTime(at, locale)}</time>
      </div>
      {reply?.summary && <p className="ticket-result-description">{reply.summary}</p>}
      {failure && (
        <div className="ticket-result-failure">
          <p>{failureTitle(failure, t)}</p>
          {failureDetail(failure) && <p>{failureDetail(failure)}</p>}
        </div>
      )}
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button" onClick={() => setAttempt((value) => value + 1)}>
          {t("Retry")}
        </button>
      )}
      {!result && !error && <p className="ticket-result-loading loading">{t("Loading…")}</p>}
      {result && reply && !text?.trim() && (
        <p className="ticket-result-unavailable">
          {t(
            text === undefined
              ? "The reply text for this run is unavailable."
              : "This reply is empty.",
          )}
        </p>
      )}
      {result && !reply && !text?.trim() && (
        <p className="ticket-result-unavailable">{t("This result is unavailable.")}</p>
      )}
      {text?.trim() && (
        <div className="ticket-result-body">
          <Markdown source={text} />
          <AssistantFooter
            text={text}
            quote={
              actions && reply
                ? (excerpt) =>
                    actions.quote(excerpt, {
                      kind: "message",
                      ticketId,
                      conversationId: WorkerIdValue.number(workerId),
                      key: `${reply.entryId}:0`,
                    })
                : undefined
            }
          />
        </div>
      )}
      {actions && record && (
        <button
          className="transcript-action ticket-open-record"
          type="button"
          onClick={() => actions.open(record)}
        >
          {t("View execution record")} <ChevronRight aria-hidden="true" />
        </button>
      )}
      {!!result?.editedPaths.length && (
        <section className="ticket-result-files" aria-label={t("Changed files")}>
          <h4>{t("Changed files")}</h4>
          <ul>
            {result.editedPaths.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  className="ticket-link"
                  onClick={() => actions?.file(path, at, workerId)}
                >
                  <code>{path}</code>
                </button>
                <ChangeCounts entry={actions?.change(path, workerId)} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
