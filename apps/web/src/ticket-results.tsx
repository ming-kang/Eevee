import {
  type EeveeEvent,
  formatEeveeRef,
  type ProjectId,
  type TicketId,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsResponse,
  type WorkerId,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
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
import { api, errorMessage, useQuery } from "./api.ts";
import type { TicketPanel } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import { useViewState } from "./navigation.ts";
import { useNow, useProjectSignal } from "./project-events.tsx";
import { relativeTime } from "./project-events-core.ts";
import type { Quote } from "./quote.ts";
import { failureTitle } from "./run-feedback.ts";
import {
  earlierSpecVersion,
  loadTicketResultRange,
  mergeTicketResultPage,
  reportIndexLabel,
  reportSummaryText,
  reportTranscript,
  resolveTicketResult,
  ticketResultsOutsideTimeline,
  ticketResultsStale,
  ticketResultUnavailable,
} from "./ticket-results-core.ts";
import { AssistantFooter } from "./transcript-work.tsx";
import { CopyButton, ErrorLine } from "./ui.tsx";

export const ReportActions = createContext<
  | {
      open: (panel: TicketPanel) => void;
      quote: Quote;
      report: (workerId: WorkerId, view: "result" | "report") => void;
      file: (path: string, at: number, workerId: WorkerId) => void;
    }
  | undefined
>(undefined);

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

function resultReviewLabel(result: TicketResultSummary, t: Translate) {
  const status = resultReviewStatus(result);
  return status ? t(RESULT_REVIEW_LABELS[status]) : undefined;
}

function absoluteTime(at: number, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
}

function ResultTime({ at, now, locale }: { at: number; now: number; locale: string }) {
  const absolute = absoluteTime(at, locale);
  return (
    <time className="timeline-time" dateTime={new Date(at).toISOString()} title={absolute}>
      {relativeTime(at, Math.max(now, at), locale)}
    </time>
  );
}

function useTicketResultIndex(projectId: ProjectId, ticketId: TicketId, reportsOnly: boolean) {
  const [page, setPage] = useState<TicketResultsResponse>({ results: [], more: false });
  const [floor, setFloor] = useViewState<number | undefined>(
    `results:${ticketId}:${reportsOnly ? "reports" : "all"}`,
    undefined,
  );
  const [request, setRequest] = useState<{ before?: number; floor?: number }>(() =>
    floor === undefined ? {} : { floor },
  );
  const extended = useRef(floor !== undefined);
  const oldest = page.results.at(-1)?.dispatchNo;
  useEffect(() => {
    if (extended.current && oldest !== undefined) setFloor(oldest);
  }, [oldest, setFloor]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    loadTicketResultRange(
      (query) => api.listTicketResults(projectId, ticketId, { ...query, reportsOnly, signal }),
      request,
    ).then(
      (response) => {
        if (signal.aborted) return;
        setPage((current) => mergeTicketResultPage(current, response));
        setBusy(false);
      },
      (cause) => {
        if (signal.aborted) return;
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
    return () => controller.abort();
  }, [projectId, ticketId, reportsOnly, request]);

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
  view = "result",
  label,
  at,
  now,
}: {
  workerId: WorkerId;
  view?: "report" | "result";
  label: string;
  at?: number;
  now: number;
}) {
  const { locale } = useI18n();
  const actions = useContext(ReportActions);
  return (
    <button
      type="button"
      className="timeline-item ticket-disclosure"
      onClick={() => actions?.report(workerId, view)}
    >
      <ChevronRight aria-hidden="true" />
      <span className="timeline-label" title={label}>
        {label}
      </span>
      {at !== undefined && <ResultTime at={at} now={now} locale={locale} />}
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
        if (error instanceof EeveeApiError && error.status === 404) return null;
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
      {busy && <p className="ticket-result-loading">{t("Loading…")}</p>}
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
            <span>{label}</span>
            <CopyButton
              label="Copy link"
              successToast="Link copied"
              getText={() =>
                formatEeveeRef({
                  kind: "worker",
                  projectId,
                  workerId,
                  view,
                })
              }
            />
            <span>
              {result.workerTitle ?? t("Worker")} {result.workerId}
            </span>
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
              {result.failure.detail && <p>{result.failure.detail}</p>}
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

function reportLabel(result: TicketResultSummary, t: Translate) {
  const review = resultReviewLabel(result, t);
  return `${reportIndexLabel(result)}${review ? ` · ${review}` : ""}`;
}

export function TicketResultHistory({
  projectId,
  ticketId,
  events,
  now,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  events?: readonly EeveeEvent[];
  now: number;
}) {
  const { t } = useI18n();
  const index = useTicketResultIndex(projectId, ticketId, events === undefined);
  const heading = t(events ? "Earlier results" : "Work history");
  const visible = useMemo(
    () =>
      events
        ? ticketResultsOutsideTimeline(index.results, events)
        : index.results.filter(reportTranscript),
    [index.results, events],
  );
  if (!visible.length && !index.busy && !index.more && !index.error)
    return <p className="ticket-result-loading">{t("No reports yet.")}</p>;
  return (
    <section className="ticket-result-history" aria-label={heading}>
      <h3>{heading}</h3>
      <ErrorLine message={index.error} />
      {index.busy && !visible.length && (
        <p className="ticket-result-loading">{t("Loading reports…")}</p>
      )}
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
                view={events ? "result" : "report"}
                label={events ? historyLabel(result, t) : reportLabel(result, t)}
                at={result.at}
                now={now}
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
          {index.error ? t("Retry") : t(events ? "Load earlier results" : "Load earlier reports")}
        </button>
      )}
    </section>
  );
}

export function TicketReports(props: { projectId: ProjectId; ticketId: TicketId }) {
  const now = useNow(30_000);
  return <TicketResultHistory key={`${props.projectId}:${props.ticketId}`} {...props} now={now} />;
}
