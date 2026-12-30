import { isClosedTicket, ticketTitle } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { useEffect, useId, useMemo } from "react";
import { useLocale } from "../../i18n.ts";
import { getRoute, navigate, useProjectRoute } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { ErrorBanner, errorToast, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { WorkerSessionSurface } from "../workers/WorkerSessionSurface.tsx";
import { labels } from "./labels.ts";
import { TicketSurface } from "./TicketSurface.tsx";
import { type TicketTabIds, TicketTopBar } from "./TicketTopBar.tsx";
import { stripDuplicateHeading } from "./ticket-view.ts";
import "./ticket.css";

export function TicketRouteSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const { ticket, error, loading, refresh } = useTicket(projectId, ticketId, { active });
  const { tickets } = useProject(projectId, { active });
  const t = labels[useLocale()];
  const uid = useId();
  const ids = useMemo<TicketTabIds>(
    () => ({
      overviewTab: `${uid}-overview-tab`,
      workersTab: `${uid}-workers-tab`,
      overviewPanel: `${uid}-overview`,
      workersListPanel: `${uid}-workers`,
      sessionPanel: `${uid}-session`,
    }),
    [uid],
  );
  const removed = !!ticket && isApiError(error, "ticket_not_found");
  const content = ticket?.content ?? "";
  const heading = useMemo(() => ticketTitle(content), [content]);
  const body = useMemo(() => stripDuplicateHeading(content, heading), [content, heading]);

  useEffect(() => {
    if (!active || !removed || getRoute() !== route) return;
    errorToast(t.removed, error);
    navigate({ projectId, view: "board" }, { replace: true });
  }, [active, error, projectId, removed, route, t]);

  if (!ticket || removed) {
    return (
      <div className="td-wait">
        {error !== undefined ? (
          <ErrorBanner error={error} onRetry={refresh} />
        ) : (
          loading && <Spinner />
        )}
      </div>
    );
  }

  const summary = tickets.find((item) => item.id === ticketId);
  const latest = summary && summary.revision >= ticket.revision ? summary : ticket;
  const title = heading || summary?.title || ticketId;
  const inSession = Boolean(route.workerId);
  return (
    <div className="td-surface">
      <TicketTopBar
        route={route}
        active={active}
        updatedAt={latest.updatedAt}
        closed={isClosedTicket(latest)}
        refresh={refresh}
        ids={ids}
      />
      {error !== undefined && !inSession && (
        <div className="td-banner">
          <ErrorBanner error={error} onRetry={refresh} />
        </div>
      )}
      <TicketSurface
        active={active}
        ids={ids}
        inSession={inSession}
        title={title}
        body={body}
        revision={ticket.revision}
        workers={ticket.workers}
      />
      {inSession && (
        <div
          className="td-session-panel"
          id={ids.sessionPanel}
          role="tabpanel"
          aria-labelledby={ids.workersTab}
        >
          <WorkerSessionSurface key={route.workerId} active={active} />
        </div>
      )}
    </div>
  );
}
