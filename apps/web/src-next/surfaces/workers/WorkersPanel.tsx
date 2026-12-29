import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { formatHash } from "../../route.ts";
import { useProjectRoute } from "../../router-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { EmptyState, ErrorBanner, Spinner, WorkerStatusBadge } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";

export function WorkersPanel({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (!route.ticketId) throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const { ticket, error, refresh } = useTicket(projectId, ticketId, { active });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/${ticketId}/workers`, scroll, active && !!ticket);
  if (error) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!ticket) return <Spinner />;
  if (!ticket.workers.length)
    return <EmptyState title={pickLabel(locale, "暂无成员", "No workers")} />;
  return (
    <div className="panel-scroll" ref={scroll}>
      <div className="panel-list">
        {ticket.workers.map((worker) => (
          <a
            className="panel-row"
            key={worker.id}
            data-worker={worker.id}
            href={formatHash({
              projectId,
              view: route.view === "tasks" ? "tasks" : "ticket",
              ticketId,
              workerId: worker.id,
            })}
          >
            <div>
              {worker.title}
              <div className="panel-meta">{worker.id}</div>
            </div>
            <WorkerStatusBadge status={worker.failure ? "failed" : worker.activity} />
          </a>
        ))}
      </div>
    </div>
  );
}
