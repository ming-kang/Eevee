import type {
  EeveeEvent,
  ProjectId,
  TicketId,
  TicketResult,
  TicketResultSummary,
  TicketResultsResponse,
  WorkerId,
  WorkspaceGitEntry,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { ChevronRight } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import type { TicketPanel } from "./board.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import { useViewState } from "./navigation.ts";
import { useProjectSignal } from "./project-events.tsx";
import { absoluteTime } from "./project-events-core.ts";
import type { Quote } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { failureDetail, failureTitle } from "./run-feedback.ts";
import {
  earlierSpecVersion,
  hasEarlierResults,
  loadTicketResultRange,
  mergeTicketResultPage,
  reportSummaryText,
  reportTranscript,
  resolveTicketResult,
  ticketResultsOutsideTimeline,
  ticketResultsStale,
  ticketResultUnavailable,
} from "./ticket-results-core.ts";
import { AssistantFooter } from "./transcript-work.tsx";
import { ErrorLine } from "./ui.tsx";

export const ReportActions = createContext<
  | {
      open: (panel: TicketPanel) => void;
      quote: Quote;
      report: (workerId: WorkerId, view: "result" | "report") => void;
      file: (path: string, at: number, workerId: WorkerId) => void;
      change: (path: string, workerId: WorkerId) => WorkspaceGitEntry | undefined;
    }
  | undefined
>(undefined);

function ChangeCounts({ entry }: { entry: WorkspaceGitEntry | undefined }) {
  const { t } = useI18n();
  if (entry?.additions === undefined || entry.deletions === undefined) return null;
  return (
    <span
      className="pierre-diff-stat"
      title={t("Current difference from the last commit, not a snapshot of that run.")}
    >
      <span data-added>+{entry.additions}</span> <span data-removed>−{entry.deletions}</span>
    </span>
  );
}

const RESULT_OUTCOME_LABELS = {
  review: "Report ready",
  blocked: "Blocked",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<TicketResultSummary["outcome"], LocaleKey>;

function outcomeLabel(result: TicketResultSummary, available = !!result.entryRef): LocaleKey {
  return result.outcome === "review" && !available
    ? "Run ended"
    : RESULT_OUTCOME_LABELS[result.outcome];
}

const RESULT_REVIEW_LABELS = {
  pending: "Review pending",
  accepted: "Review accepted",
  rejected: "Review not accepted",
} as const satisfies Record<string, LocaleKey>;

function resultReviewStatus(
  result: Pick<TicketResultSummary, "outcome" | "accepted" | "entryRef">,
): keyof typeof RESULT_REVIEW_LABELS | undefined {
  if (!result.entryRef) return;
  if (result.accepted !== undefined) return result.accepted ? "accepted" : "rejected";
  return result.outcome === "review" || result.outcome === "blocked" ? "pending" : undefined;
}

export function resultReviewLabel(result: TicketResultSummary, t: Translate) {
  const status = resultReviewStatus(result);
  return status ? t(RESULT_REVIEW_LABELS[status]) : undefined;
}

export function useTicketResultIndex(projectId: ProjectId, ticketId: TicketId) {
  const [page, setPage] = useState<TicketResultsResponse>({ results: [], more: false });
  const [floor, setFloor] = useViewState<number | undefined>(`results:${ticketId}`, undefined);
  const [request, setRequest] = useState<{ before?: number; floor?: number }>(() =>
    floor === undefined ? {} : { floor },
  );
  const extended = useRef(floor !== undefined);
  const oldest = page.results.at(-1)?.dispatchNo;
  useEffect(() => {
    if (extended.current && oldest !== undefined) setFloor(oldest);
  }, [oldest, setFloor]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<Problem>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError(undefined);
    loadTicketResultRange(
      (query) => api.listTicketResults(projectId, ticketId, { ...query, signal }),
      request,
    ).then(
      (response) => {
        if (signal.aborted) return;
        setPage((current) => mergeTicketResultPage(current, response));
        setBusy(false);
      },
      (cause) => {
        if (signal.aborted) return;
        const problem = toProblem(cause);
        if (problem.offline) return;
        setError(problem);
        setBusy(false);
      },
    );
    return () => controller.abort();
  }, [projectId, ticketId, request]);

  useProjectSignal((signal) => {
    if (!ticketResultsStale(signal, ticketId)) return;
    setRequest(
      page.results.length ? { floor: page.more ? page.results.at(-1)?.dispatchNo : 1 } : {},
    );
  });

  return {
    ...page,
    busy,
    error,
    loadEarlier: () => {
      extended.current = true;
      setRequest({ before: oldest });
    },
    retry: () => setRequest({ ...request }),
  };
}

export function TicketResultLink({
  workerId,
  label,
  at,
}: {
  workerId: WorkerId;
  label: string;
  at?: number;
}) {
  const actions = useContext(ReportActions);
  return (
    <button
      type="button"
      className="timeline-item ticket-disclosure"
      onClick={() => actions?.report(workerId, "result")}
    >
      <ChevronRight aria-hidden="true" />
      <span className="timeline-label" title={label}>
        {label}
      </span>
      {at !== undefined && <RelativeTime className="timeline-time" at={at} />}
    </button>
  );
}

function resultUnavailableLabel(result: TicketResult): LocaleKey | undefined {
  switch (ticketResultUnavailable(result)) {
    case "failed":
      return "This run failed, so no report was recorded.";
    case "stopped":
      return "This run was stopped before a report was recorded.";
    case "missing":
      return "The report text for this run is unavailable.";
    default:
      return undefined;
  }
}

export function TicketResultDetails({
  id,
  projectId,
  ticketId,
  workerId,
  view = "result",
  currentSpecVersion,
}: {
  id?: string;
  projectId: ProjectId;
  ticketId: TicketId;
  workerId: WorkerId;
  view?: "report" | "result";
  currentSpecVersion: number;
}) {
  const { t, locale } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const actions = useContext(ReportActions);
  useProjectSignal((signal) => {
    if (ticketResultsStale(signal, ticketId)) setAttempt((value) => value + 1);
  });
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const { result } = await api.getTicketResult(projectId, ticketId, workerId, signal);
        return resolveTicketResult(result, workerId, view);
      } catch (error) {
        if (isApiError(error, "ticket_not_found")) return null;
        throw error;
      }
    },
    [projectId, ticketId, workerId, view],
  );
  const { data: result, error } = useQuery(load, attempt);
  const busy = result === undefined && !error;
  const unavailable = result ? resultUnavailableLabel(result) : undefined;
  const earlierVersion = result
    ? earlierSpecVersion(result.specVersion, currentSpecVersion)
    : undefined;
  const reviewStatus = result && !unavailable ? resultReviewStatus(result) : undefined;
  const record = result && reportTranscript(result);
  const label = `${t("Historical result")} · ${workerId}`;
  return (
    <section id={id} className="ticket-result-detail" aria-label={label} aria-busy={busy}>
      {busy && <p className="ticket-result-loading loading">{t("Loading…")}</p>}
      {result === null && (
        <p className="ticket-result-unavailable">
          {t(
            view === "report"
              ? "The report text for this run is unavailable."
              : "This result is unavailable.",
          )}
        </p>
      )}
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button" onClick={() => setAttempt((value) => value + 1)}>
          {t("Retry")}
        </button>
      )}
      {result && (
        <>
          <div className="ticket-result-meta">
            <span data-outcome={result.outcome}>{t(outcomeLabel(result, !unavailable))}</span>
            {reviewStatus && (
              <span data-review={reviewStatus}>{t(RESULT_REVIEW_LABELS[reviewStatus])}</span>
            )}
            <time dateTime={new Date(result.at).toISOString()}>
              {absoluteTime(result.at, locale)}
            </time>
            {earlierVersion !== undefined && (
              <span className="requirements-note">
                {t("Based on earlier requirements (v{version})", { version: earlierVersion })}
              </span>
            )}
          </div>
          {result.description?.trim() && (
            <p className="ticket-result-description">{result.description}</p>
          )}
          {result.failure && (
            <div className="ticket-result-failure">
              <strong>{t("Failure reason")}</strong>
              <p>{failureTitle(result.failure, t)}</p>
              {failureDetail(result.failure) && <p>{failureDetail(result.failure)}</p>}
            </div>
          )}
          {record && result.text !== undefined ? (
            result.text.trim() ? (
              <div className="ticket-result-body">
                <Markdown source={result.text} />
                <AssistantFooter
                  text={result.text}
                  quote={
                    actions &&
                    ((text) => actions.quote(text, { kind: "report", ticketId, workerId }))
                  }
                />
              </div>
            ) : (
              <p className="ticket-result-unavailable">{t("The report for this run is empty.")}</p>
            )
          ) : (
            unavailable && <p className="ticket-result-unavailable">{t(unavailable)}</p>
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
          {actions && !record && result.text !== undefined && (
            <p className="ticket-result-unavailable">
              {t("The original execution record is unavailable.")}
            </p>
          )}
          <section className="ticket-result-files" aria-label={t("Changed files")}>
            <h4>{t("Changed files")}</h4>
            {result.editedPaths.length ? (
              <ul>
                {result.editedPaths.map((path) => (
                  <li key={path}>
                    <button
                      type="button"
                      className="ticket-link"
                      onClick={() => actions?.file(path, result.at, result.workerId)}
                    >
                      <code>{path}</code>
                    </button>
                    <ChangeCounts entry={actions?.change(path, result.workerId)} />
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t("No file changes recorded.")}</p>
            )}
          </section>
        </>
      )}
    </section>
  );
}

function historyLabel(result: TicketResultSummary, t: Translate) {
  const heading = `${result.workerId} · ${t(outcomeLabel(result))}`;
  const review = resultReviewLabel(result, t);
  const preview = reportSummaryText(result);
  return `${heading}${review ? ` · ${review}` : ""}${preview ? ` — ${preview}` : ""}`;
}

export function TicketResultHistory({
  projectId,
  ticketId,
  events,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  events: readonly EeveeEvent[];
}) {
  const { t } = useI18n();
  const index = useTicketResultIndex(projectId, ticketId);
  const visible = useMemo(
    () => ticketResultsOutsideTimeline(index.results, events),
    [index.results, events],
  );
  if (!hasEarlierResults({ ...index, visible: visible.length })) return null;
  const heading = t("Earlier results");
  return (
    <section className="ticket-result-history" aria-label={heading}>
      <h3>{heading}</h3>
      <ErrorLine message={index.error} />
      {visible.length > 0 && (
        <ol className="ticket-result-history-list">
          {visible.map((result) => (
            <li
              key={result.workerId}
              data-tone={
                result.outcome === "failed" || result.outcome === "blocked"
                  ? result.outcome
                  : undefined
              }
            >
              <TicketResultLink
                workerId={result.workerId}
                label={historyLabel(result, t)}
                at={result.at}
              />
            </li>
          ))}
        </ol>
      )}
      {(index.more || index.error) && (
        <button
          type="button"
          className="transcript-action timeline-earlier"
          disabled={index.busy}
          onClick={index.error ? index.retry : index.loadEarlier}
        >
          {t(index.error ? "Retry" : "Load earlier results")}
        </button>
      )}
    </section>
  );
}
