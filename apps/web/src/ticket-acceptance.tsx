import type {
  ProjectId,
  Ticket,
  TicketAcceptance,
  TicketArtifact,
  WorkerId,
} from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, FileText } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useQuery } from "./api.ts";
import { type BoardSelection, deliveryItems } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useViewState } from "./navigation.ts";
import type { QuoteAnchor } from "./quote.ts";
import { TicketFold } from "./ticket-fold.tsx";
import { earlierSpecVersion } from "./ticket-results-core.ts";
import { ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";

export type DeliveryActions = {
  delivery: (revision: number, item?: number) => void;
  report: (workerId: WorkerId) => void;
  openSource: (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;
};
type TicketSource = { projectId: ProjectId; ticket: Ticket };

export function useDelivery(
  projectId: ProjectId,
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
  ticket,
  record,
  item,
  actions,
}: {
  ticket: Ticket;
  record: TicketAcceptance;
  item?: number;
  actions: DeliveryActions;
}) {
  const { t, locale } = useI18n();
  const at = new Date(record.at);
  const items = deliveryItems(record);
  const selected = items.find((entry) => entry.item === item)?.artifact;
  if (item !== undefined && !selected)
    return <ErrorLine message={t("This delivery item is unavailable.")} />;
  const evidence = selected?.workerId ? [selected.workerId] : record.reportWorkers;
  const earlierVersion = earlierSpecVersion(record.specVersion, ticket.specVersion);
  return (
    <article className="ticket-acceptance">
      <div className="ticket-result-meta">
        <span>{t("Accepted by Router")}</span>
        <time dateTime={at.toISOString()}>
          {at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
        </time>
        {earlierVersion !== undefined && (
          <span className="requirements-note">
            {t("Based on earlier requirements (v{version})", { version: earlierVersion })}
          </span>
        )}
      </div>
      {selected ? (
        <div className="delivery-item">
          {selected.detail && <Markdown source={selected.detail} />}
          <FileLink item={selected} actions={actions} at={record.at} />
        </div>
      ) : (
        <>
          {record.conclusion && <Markdown source={record.conclusion} />}
          {!!items.length && (
            <ul className="delivery-items">
              {items.map(({ artifact, revision, item }) => (
                <li key={`${revision}:${item}`}>
                  {artifact.detail ? (
                    <button
                      type="button"
                      className="ticket-worker-link"
                      onClick={() => actions.delivery(revision, item)}
                    >
                      {artifact.title}
                      <ChevronRight />
                    </button>
                  ) : (
                    <span className="delivery-title">{artifact.title}</span>
                  )}
                  <FileLink item={artifact} actions={actions} at={record.at} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {!!evidence.length && (
        <div className="acceptance-evidence">
          <h3>{t("Evidence")}</h3>
          {evidence.map((workerId) => {
            const worker = ticket.workers.find(({ id }) => id === workerId);
            return (
              <button
                className="ticket-link"
                key={workerId}
                type="button"
                onClick={() => actions.report(workerId)}
              >
                {worker ? workerDisplayName(worker) : workerId}
                <ChevronRight />
              </button>
            );
          })}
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
  const earlier = data?.acceptances.filter(
    ({ revision }) => revision !== ticket.acceptance?.revision,
  );
  if (!error && !earlier?.length && before === undefined) return null;
  return (
    <TicketFold id={`history:${ticket.id}`} title={t("Acceptance history")}>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button" onClick={() => setAttempt((n) => n + 1)}>
          {t("Retry")}
        </button>
      )}
      {earlier?.map((record) => (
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
    </TicketFold>
  );
}
