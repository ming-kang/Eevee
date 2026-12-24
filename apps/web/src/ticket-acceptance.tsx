import {
  currentAcceptance,
  type Ticket,
  type TicketAcceptance,
  type TicketArtifact,
  type WorkerId,
} from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, FileText } from "lucide-react";
import { deliveryItems } from "./board.ts";
import { EarlierRequirements } from "./earlier-requirements.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { QuoteAnchor } from "./quote.ts";
import { TicketFold } from "./ticket-fold.tsx";
import { ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";

export type DeliveryActions = {
  delivery: (revision: number, item?: number) => void;
  report: (workerId: WorkerId) => void;
  openSource: (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;
};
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
  return (
    <article className="ticket-acceptance">
      <div className="ticket-result-meta">
        <time dateTime={at.toISOString()}>
          {at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
        </time>
        <EarlierRequirements recorded={record.specVersion} current={ticket.specVersion} />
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

export function AcceptanceHistory({
  ticket,
  actions,
}: {
  ticket: Ticket;
  actions: DeliveryActions;
}) {
  const { t, locale } = useI18n();
  const current = currentAcceptance(ticket);
  const earlier = ticket.acceptances.filter((record) => record !== current).toReversed();
  if (!earlier.length) return null;
  return (
    <TicketFold id={`history:${ticket.id}`} title={t("Acceptance history")}>
      {earlier.map((record) => (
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
    </TicketFold>
  );
}
