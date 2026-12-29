import { ChevronRight } from "lucide-react";
import { useLocale } from "../../i18n.ts";
import { formatHash } from "../../route.ts";
import { useProjectRoute } from "../../router-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { EmptyState, ErrorBanner, Spinner, workerStatusLabel } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { labels } from "./labels.ts";
import { failureDescription, sortTicketWorkers } from "./workers.ts";
import "./session.css";

export function WorkersPanel({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const { ticket, error, refresh } = useTicket(projectId, ticketId, { active });
  const locale = useLocale();
  const t = labels[locale];
  if (!active) return null;
  if (!ticket)
    return error !== undefined ? <ErrorBanner error={error} onRetry={refresh} /> : <Spinner />;
  if (!ticket.workers.length) return <EmptyState title={t.empty} />;
  return (
    <ul className="ws-list">
      {sortTicketWorkers(ticket.workers).map((worker) => {
        const { id, title, profile, activity, failure, reply } = worker;
        const state =
          failure && activity === "idle" ? undefined : workerStatusLabel(activity, locale);
        const summary = reply?.summary?.trim();
        const previous = failure || activity === "running" || activity === "queued";
        return (
          <li key={id}>
            <a
              className="ws-member"
              data-worker={id}
              href={formatHash({ projectId, view: "ticket", ticketId, workerId: id })}
            >
              <strong className="ws-truncate" title={title}>
                {title}
              </strong>
              <ChevronRight size={16} aria-hidden="true" />
              <span className="ws-meta">{[id, profile, state].filter(Boolean).join(" · ")}</span>
              {failure && (
                <span className="ws-cause">
                  {t.lastFailure} · {failureDescription(failure, locale)}
                </span>
              )}
              {summary && (
                <span className="ws-summary">
                  {previous && t.previousReply}
                  {summary}
                </span>
              )}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
