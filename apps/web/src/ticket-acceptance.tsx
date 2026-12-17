import {
  formatReportId,
  parseReportId,
  type Ticket,
  type TicketAcceptance,
  type TicketArtifact,
} from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, FileText } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useViewState } from "./navigation.ts";
import type { QuoteAnchor } from "./quote.ts";
import { ErrorLine } from "./ui.tsx";

export type DeliveryActions = {
  delivery: (revision: number, artifactId?: string) => void;
  report: (run: number) => void;
  openSource: (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;
};
type TicketSource = { projectId: string; ticket: Ticket };

export function useDelivery(
  projectId: string,
  ticket: Ticket | undefined,
  target: BoardSelection["delivery"],
) {
  const ticketId = ticket?.id;
  const revision = target?.revision;
  const latest = ticket?.acceptance;
  const historical = !!ticketId && !!revision && revision !== latest?.revision;
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!ticketId || !revision) return null;
      const page = await api.listTicketAcceptances(projectId, ticketId, {
        before: revision + 1,
        limit: 1,
        signal,
      });
      return page.acceptances.find((record) => record.revision === revision) ?? null;
    },
    [projectId, ticketId, revision],
  );
  const { data, error } = useQuery(load, 0, historical);
  return {
    record: historical ? (data && data.revision !== revision ? undefined : data) : latest,
    error: historical ? error : undefined,
  };
}

function FileLink({
  item,
  actions,
  at,
}: {
  item: TicketArtifact;
  actions: DeliveryActions;
  at: number;
}) {
  const { path, href, line, workspace } = item;
  const { t } = useI18n();
  return (
    <>
      {path && (
        <button
          type="button"
          className="ticket-link"
          onClick={() =>
            actions.openSource(
              { kind: "file", path, start: line, ...(workspace && { workspace }) },
              undefined,
              at,
            )
          }
        >
          <FileText />
          {path}
          {line && `:${line}`}
        </button>
      )}
      {href && /^https?:\/\//i.test(href) && (
        <a className="ticket-link" target="_blank" rel="noopener noreferrer" href={href}>
          {t("Open link")}
          <ArrowUpRight />
        </a>
      )}
    </>
  );
}

export function AcceptedWork({
  record,
  artifactId,
  actions,
  overview = false,
}: {
  record: TicketAcceptance;
  artifactId?: string;
  actions: DeliveryActions;
  overview?: boolean;
}) {
  const { t, locale } = useI18n();
  const at = new Date(record.at);
  const selected = record.artifacts?.find((item) => item.id === artifactId);
  if (artifactId && !selected)
    return <ErrorLine message={t("This delivery item is unavailable.")} />;
  const run = selected?.reportId && parseReportId(selected.reportId);
  const evidence = run ? [run] : record.runs;
  const hasOutcome = Boolean(record.conclusion?.trim() || record.artifacts?.length);
  return (
    <article className="ticket-acceptance">
      <div className="ticket-result-meta">
        <span>{t("Accepted by Router")}</span>
        <time dateTime={at.toISOString()}>
          {at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
        </time>
        <span>{t("Requirements v{version}", { version: record.specVersion })}</span>
      </div>
      {selected ? (
        <div className="delivery-item">
          {selected.detail && <Markdown source={selected.detail} />}
          <FileLink item={selected} actions={actions} at={record.at} />
        </div>
      ) : (
        <>
          {record.conclusion && <Markdown source={record.conclusion} />}
          {!!record.artifacts?.length && (
            <ul className="delivery-items">
              {record.artifacts.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="ticket-worker-link"
                    onClick={() => actions.delivery(record.revision, item.id)}
                  >
                    {item.title}
                    <ChevronRight />
                  </button>
                  <FileLink item={item} actions={actions} at={record.at} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {overview && hasOutcome ? (
        <button
          type="button"
          className="ticket-link"
          onClick={() => actions.delivery(record.revision)}
        >
          {t("View delivery")}
          <ChevronRight />
        </button>
      ) : (
        <div className="acceptance-evidence">
          <h3>{t("Evidence")}</h3>
          {evidence.map((number) => (
            <button
              className="ticket-link"
              key={number}
              type="button"
              onClick={() => actions.report(number)}
            >
              {formatReportId(number)}
              <ChevronRight />
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

const NO_PAGES: readonly number[] = [];

export function AcceptanceHistory({
  projectId,
  ticket,
  actions,
}: TicketSource & { actions: DeliveryActions }) {
  const { t, locale } = useI18n();
  const [pages, setPages] = useViewState<readonly number[]>(`acceptances:${ticket.id}`, NO_PAGES);
  const [attempt, setAttempt] = useState(0);
  const before = pages.at(-1);
  const load = useCallback(
    (signal: AbortSignal) =>
      api.listTicketAcceptances(projectId, ticket.id, { limit: 5, before, signal }),
    [projectId, ticket.id, before],
  );
  const { data, error } = useQuery(
    load,
    attempt + (before ? 0 : (ticket.acceptance?.revision ?? 0)),
  );
  const next = data?.more ? data.acceptances.at(-1)?.revision : undefined;
  if (!error && !data?.acceptances.length && !before)
    return <p className="ticket-result-loading">{t(data ? "No acceptances yet." : "Loading…")}</p>;
  return (
    <section className="acceptance-history" aria-label={t("Acceptance history")}>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button" onClick={() => setAttempt((n) => n + 1)}>
          {t("Retry")}
        </button>
      )}
      {data?.acceptances.map((record) => (
        <button
          type="button"
          className="ticket-worker-link"
          key={record.revision}
          onClick={() => actions.delivery(record.revision)}
        >
          <span>
            {new Date(record.at).toLocaleString(locale)} ·{" "}
            {record.conclusion || t("Requirements v{version}", { version: record.specVersion })}
          </span>
          <ChevronRight />
        </button>
      ))}
      {before !== undefined && (
        <button
          type="button"
          className="transcript-action"
          onClick={() => setPages(pages.slice(0, -1))}
        >
          {t("Newer acceptances")}
        </button>
      )}
      {next !== undefined && (
        <button
          type="button"
          className="transcript-action"
          onClick={() => setPages([...pages, next])}
        >
          {t("Earlier acceptances")}
        </button>
      )}
    </section>
  );
}
