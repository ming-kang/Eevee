import type {
  EeveeEvent,
  TicketResult,
  TicketResultSummary,
  TicketResultsResponse,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import { relativeTime } from "./project-events-core.ts";
import {
  earlierSpecVersion,
  mergeTicketResultPage,
  ticketResultsOutsideTimeline,
  ticketResultUnavailable,
} from "./ticket-results-core.ts";
import { ErrorLine } from "./ui.tsx";

const RESULT_PAGE_SIZE = 20;
const RESULT_OUTCOME_LABELS = {
  review: "Report ready",
  blocked: "Blocked",
  failed: "Failed",
  stopped: "Stopped",
} as const satisfies Record<TicketResultSummary["outcome"], LocaleKey>;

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

export function TicketResultDisclosure({
  projectId,
  ticketId,
  run,
  label,
  at,
  now,
  currentSpecVersion,
}: {
  projectId: string;
  ticketId: string;
  run: number;
  label: string;
  at: number;
  now: number;
  currentSpecVersion: number;
}) {
  const { locale } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="timeline-item ticket-disclosure"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((current) => !current)}
      >
        <ChevronRight aria-hidden="true" />
        <span className="timeline-label" title={label}>
          {label}
        </span>
        <ResultTime at={at} now={now} locale={locale} />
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
  const label = `${t("Historical result")} · ${t("Run {run}", { run })}`;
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
              {t("Worker")} #{result.conversationId}
            </span>
            <span data-outcome={result.outcome}>{t(RESULT_OUTCOME_LABELS[result.outcome])}</span>
            <time dateTime={new Date(result.at).toISOString()}>
              {absoluteTime(result.at, locale)}
            </time>
            {earlierVersion !== undefined && (
              <span className="requirements-note">
                {t("Based on earlier requirements (v{version})", { version: earlierVersion })}
              </span>
            )}
          </div>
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
              </div>
            ) : (
              <p className="ticket-result-unavailable">{t("The report for this run is empty.")}</p>
            )
          ) : (
            unavailable && <p className="ticket-result-unavailable">{t(unavailable)}</p>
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
  const preview = result.preview ?? result.failure?.reason;
  return preview ? `${heading} — ${preview}` : heading;
}

export function TicketResultHistory({
  projectId,
  ticketId,
  events,
  now,
  currentSpecVersion,
}: {
  projectId: string;
  ticketId: string;
  events: readonly EeveeEvent[];
  now: number;
  currentSpecVersion: number;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState<TicketResultsResponse>({ results: [], more: false });
  const [request, setRequest] = useState<{ before?: number }>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    api
      .listTicketResults(projectId, ticketId, { ...request, limit: RESULT_PAGE_SIZE, signal })
      .then(
        (next) => {
          if (signal.aborted) return;
          setPage((current) => mergeTicketResultPage(current, next));
          setBusy(false);
        },
        (cause) => {
          if (signal.aborted) return;
          setError(errorMessage(cause));
          setBusy(false);
        },
      );
    return () => controller.abort();
  }, [projectId, ticketId, request]);
  const visible = useMemo(
    () => ticketResultsOutsideTimeline(page.results, events),
    [page.results, events],
  );
  if (!visible.length && !page.more && !error) return null;
  return (
    <section className="ticket-result-history" aria-label={t("Earlier results")}>
      <h3>{t("Earlier results")}</h3>
      <ErrorLine message={error} />
      {visible.length > 0 && (
        <ol className="ticket-result-history-list">
          {visible.map((result) => (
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
                label={historyLabel(result, t)}
                at={result.at}
                now={now}
                currentSpecVersion={currentSpecVersion}
              />
            </li>
          ))}
        </ol>
      )}
      {(page.more || error) && (
        <button
          type="button"
          className="transcript-action timeline-earlier"
          disabled={busy}
          onClick={() => setRequest(error ? { ...request } : { before: page.results.at(-1)?.run })}
        >
          {error ? t("Retry") : t("Load earlier results")}
        </button>
      )}
    </section>
  );
}
