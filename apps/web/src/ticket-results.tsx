import {
  type EeveeEvent,
  formatReportId,
  type TicketResult,
  type TicketResultSummary,
  type TicketResultsResponse,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { ChevronRight } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import type { BoardSelection, TicketPanel } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import { useNow, useProjectSignal } from "./project-events.tsx";
import { relativeTime } from "./project-events-core.ts";
import {
  applyReportDescription,
  earlierSpecVersion,
  loadTicketResultRange,
  mergeTicketResultPage,
  type ReportDescriptionUpdate,
  reportIndexLabel,
  reportSummaryText,
  reportTranscript,
  ticketResultsOutsideTimeline,
  ticketResultUnavailable,
} from "./ticket-results-core.ts";
import { AssistantFooter } from "./transcript-work.tsx";
import { ErrorLine } from "./ui.tsx";

export const ReportActions = createContext<
  | {
      open: (panel: TicketPanel) => void;
      quote: (text: string) => void;
    }
  | undefined
>(undefined);

const RESULT_OUTCOME_LABELS = {
  review: "Report ready",
  blocked: "Blocked",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<TicketResultSummary["outcome"], LocaleKey>;

const RESULT_REVIEW_LABELS = {
  pending: "Review pending",
  accepted: "Review accepted",
  rejected: "Review not accepted",
} as const satisfies Record<string, LocaleKey>;

function resultReviewStatus(
  result: Pick<TicketResultSummary, "outcome" | "accepted">,
): keyof typeof RESULT_REVIEW_LABELS | undefined {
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

function useTicketResultIndex(projectId: string, ticketId: string, reportsOnly: boolean) {
  const [page, setPage] = useState<TicketResultsResponse>({ results: [], more: false });
  const [request, setRequest] = useState<{ before?: number; floor?: number }>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const pending = useRef<ReportDescriptionUpdate[]>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const updates: ReportDescriptionUpdate[] = [];
    pending.current = updates;
    setBusy(true);
    setError("");
    loadTicketResultRange(
      (query) => api.listTicketResults(projectId, ticketId, { ...query, reportsOnly, signal }),
      request,
    ).then(
      (response) => {
        if (signal.aborted) return;
        pending.current = undefined;
        setPage((current) => mergeTicketResultPage(current, response, updates));
        setBusy(false);
      },
      (cause) => {
        if (signal.aborted) return;
        pending.current = undefined;
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
    return () => controller.abort();
  }, [projectId, ticketId, reportsOnly, request]);

  useProjectSignal((signal) => {
    if (signal.type === "event") {
      const { event } = signal;
      if (event.ticketId !== ticketId) return;
      if (event.type === "report.described") {
        const update = {
          run: event.run,
          conversationId: event.conversationId,
          description: event.data.description,
          accepted: event.data.accepted,
        };
        pending.current?.push(update);
        setPage((current) => {
          const results = applyReportDescription(current.results, update);
          return results === current.results ? current : { ...current, results };
        });
        return;
      }
      if (event.type !== "run.ended" || (reportsOnly && !event.data.reportRef)) return;
    }
    setRequest(page.results.length ? { floor: page.more ? page.results.at(-1)?.run : 1 } : {});
  });

  return {
    ...page,
    busy,
    error,
    loadEarlier: () => setRequest({ before: page.results.at(-1)?.run }),
    retry: () => setRequest({ ...request }),
  };
}

export function TicketResultDisclosure({
  projectId,
  ticketId,
  run,
  label,
  at,
  focus,
  now,
  currentSpecVersion,
}: {
  projectId: string;
  ticketId: string;
  run: number;
  label: string;
  at?: number;
  focus?: BoardSelection["resultFocus"];
  now: number;
  currentSpecVersion: number;
}) {
  const { locale } = useI18n();
  const [open, setOpen] = useState(!!focus);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!focus) return;
    setOpen(true);
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: "start" });
  }, [focus]);
  const id = useId();
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="timeline-item ticket-disclosure"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((current) => !current)}
      >
        <ChevronRight aria-hidden="true" />
        <span className="timeline-label" title={label}>
          {label}
        </span>
        {at !== undefined && <ResultTime at={at} now={now} locale={locale} />}
      </button>
      {open && (
        <TicketResultDetails
          id={id}
          projectId={projectId}
          ticketId={ticketId}
          run={run}
          currentSpecVersion={currentSpecVersion}
        />
      )}
    </>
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
  run,
  currentSpecVersion,
}: {
  id?: string;
  projectId: string;
  ticketId: string;
  run: number;
  currentSpecVersion: number;
}) {
  const { t, locale } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const actions = useContext(ReportActions);
  useProjectSignal((signal) => {
    if (
      signal.type === "snapshot" ||
      (signal.event.ticketId === ticketId &&
        signal.event.run === run &&
        signal.event.type === "report.described")
    )
      setAttempt((value) => value + 1);
  });
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        return (await api.getTicketResult(projectId, ticketId, run, signal)).result;
      } catch (error) {
        if (error instanceof EeveeApiError && error.status === 404) return null;
        throw error;
      }
    },
    [projectId, ticketId, run],
  );
  const { data: result, error } = useQuery(load, attempt);
  const busy = result === undefined && !error;
  const unavailable = result ? resultUnavailableLabel(result) : undefined;
  const earlierVersion = result
    ? earlierSpecVersion(result.specVersion, currentSpecVersion)
    : undefined;
  const reviewStatus = result ? resultReviewStatus(result) : undefined;
  const record = result && reportTranscript(result);
  const label = `${t("Historical result")} · ${result?.reportId ?? t("Run {run}", { run })}`;
  return (
    <section id={id} className="ticket-result-detail" aria-label={label} aria-busy={busy}>
      {busy && <p className="ticket-result-loading">{t("Loading…")}</p>}
      {result === null && (
        <p className="ticket-result-unavailable">
          {t("The report text for this run is unavailable.")}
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
            <span>
              {result.workerTitle ?? t("Worker")} #{result.conversationId}
            </span>
            <span data-outcome={result.outcome}>{t(RESULT_OUTCOME_LABELS[result.outcome])}</span>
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
              <p>{result.failure.reason}</p>
              {result.failure.detail && <p>{result.failure.detail}</p>}
            </div>
          )}
          {result.text !== undefined ? (
            result.text.trim() ? (
              <div className="ticket-result-body">
                <Markdown source={result.text} />
                <AssistantFooter text={result.text} quote={actions?.quote} />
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
                    <code>{path}</code>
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
  const heading = `${t("Run {run}", { run: result.run })} · ${t(RESULT_OUTCOME_LABELS[result.outcome])}`;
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
  focus,
  now,
  currentSpecVersion,
}: {
  projectId: string;
  ticketId: string;
  events?: readonly EeveeEvent[];
  focus?: BoardSelection["resultFocus"];
  now: number;
  currentSpecVersion: number;
}) {
  const { t } = useI18n();
  const index = useTicketResultIndex(projectId, ticketId, events === undefined);
  const heading = t(events ? "Earlier results" : "Work history");
  const visible = useMemo(
    () => (events ? ticketResultsOutsideTimeline(index.results, events) : index.results),
    [index.results, events],
  );
  if (!visible.length && !focus && !index.more && !index.error) return null;
  const linked = focus && visible.find((result) => result.run === focus.run);
  return (
    <section className="ticket-result-history" aria-label={heading}>
      <h3>{heading}</h3>
      <ErrorLine message={index.error} />
      {(focus || visible.length > 0) && (
        <ol className="ticket-result-history-list">
          {focus && (
            <li key={focus.run}>
              <TicketResultDisclosure
                projectId={projectId}
                ticketId={ticketId}
                run={focus.run}
                focus={focus}
                label={linked ? reportLabel(linked, t) : formatReportId(focus.run)}
                at={linked?.at}
                now={now}
                currentSpecVersion={currentSpecVersion}
              />
            </li>
          )}
          {visible
            .filter((result) => result.run !== focus?.run)
            .map((result) => (
              <li
                key={result.run}
                data-tone={
                  result.outcome === "failed" || result.outcome === "blocked"
                    ? result.outcome
                    : undefined
                }
              >
                <TicketResultDisclosure
                  projectId={projectId}
                  ticketId={ticketId}
                  run={result.run}
                  label={events ? historyLabel(result, t) : reportLabel(result, t)}
                  at={result.at}
                  now={now}
                  currentSpecVersion={currentSpecVersion}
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

export function TicketReports(props: {
  focus?: BoardSelection["resultFocus"];
  projectId: string;
  ticketId: string;
  currentSpecVersion: number;
}) {
  const now = useNow(30_000);
  return <TicketResultHistory key={`${props.projectId}:${props.ticketId}`} {...props} now={now} />;
}
