import type { Ticket, TicketAcceptance } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { TicketResultDetails } from "./ticket-results.tsx";
import { ErrorLine } from "./ui.tsx";

type TicketSource = { projectId: string; ticket: Ticket };

export function AcceptedWork({
  projectId,
  ticket,
  record,
  overview = false,
}: TicketSource & { record: TicketAcceptance; overview?: boolean }) {
  const { t, locale } = useI18n();
  const [selected, setSelected] = useState<number | undefined>(
    overview && !record.conclusion && record.runs.length === 1 ? record.runs[0] : undefined,
  );
  const at = new Date(record.at);
  return (
    <article className="ticket-acceptance">
      <div className="ticket-result-meta">
        <span>{t(record.by === "router" ? "Accepted by Router" : "Accepted by you")}</span>
        <time dateTime={at.toISOString()}>
          {at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
        </time>
        <span>{t("Requirements v{version}", { version: record.specVersion })}</span>
      </div>
      {record.conclusion && <p>{record.conclusion}</p>}
      <div className="acceptance-evidence">
        {record.runs.map((run) => (
          <button
            key={run}
            type="button"
            className="transcript-action ticket-disclosure"
            aria-expanded={selected === run}
            onClick={() => setSelected(selected === run ? undefined : run)}
          >
            <ChevronRight aria-hidden="true" />
            {t("View run {run}", { run })}
          </button>
        ))}
      </div>
      {selected !== undefined && (
        <TicketResultDetails
          key={selected}
          projectId={projectId}
          ticketId={ticket.id}
          run={selected}
          currentSpecVersion={ticket.specVersion}
        />
      )}
    </article>
  );
}

export function AcceptanceHistory({ projectId, ticket }: TicketSource) {
  const { t } = useI18n();
  const [pages, setPages] = useState<number[]>([]);
  const [attempt, setAttempt] = useState(0);
  const before = pages.at(-1);
  const load = useCallback(
    (signal: AbortSignal) =>
      api.listTicketAcceptances(projectId, ticket.id, { limit: 5, before, signal }),
    [projectId, ticket.id, before],
  );
  const { data, error } = useQuery(load, attempt);
  const next = data?.more ? data.acceptances.at(-1)?.revision : undefined;
  if (!error && !data?.acceptances.length && !before) return null;
  return (
    <section
      className="ticket-result-history acceptance-history"
      aria-label={t("Acceptance history")}
    >
      <h3>{t("Acceptance history")}</h3>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button" onClick={() => setAttempt((n) => n + 1)}>
          {t("Retry")}
        </button>
      )}
      {data?.acceptances.map((record) => (
        <AcceptedWork key={record.revision} projectId={projectId} ticket={ticket} record={record} />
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
