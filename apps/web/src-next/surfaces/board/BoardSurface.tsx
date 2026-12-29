import { isClosedTicket } from "@eevee/protocol";
import { CircleCheck, CircleDot, LoaderCircle } from "lucide-react";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { formatHash } from "../../route.ts";
import { useProjectRoute } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import "./board.css";

export function BoardSurface({ active }: SurfaceProps) {
  const { projectId } = useProjectRoute();
  const { tickets, error, counts, removed } = useProject(projectId, { active });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/board`, scroll, active && !!counts);
  const rows = tickets.toSorted(
    (a, b) => Number(isClosedTicket(a)) - Number(isClosedTicket(b)) || b.updatedAt - a.updatedAt,
  );
  return (
    <div className="panel-stack">
      {error !== undefined && <ErrorBanner error={error} />}
      <div className="panel-scroll" ref={scroll}>
        {counts ? (
          <div className="board-counts">
            <strong>
              {pickLabel(locale, "进行中", "Open")} {counts.openTickets}
            </strong>
            <span>
              {pickLabel(locale, "已关闭", "Closed")} {counts.totalTickets - counts.openTickets}
            </span>
            {counts.pendingQuestions > 0 && (
              <span>
                {pickLabel(locale, "待答", "Questions")} {counts.pendingQuestions}
              </span>
            )}
          </div>
        ) : (
          !error &&
          !removed && (
            <div className="panel-inset">
              <Spinner />
            </div>
          )
        )}
        {(removed || (counts && !tickets.length)) && (
          <EmptyState title={pickLabel(locale, "暂无工单", "No tickets")} />
        )}
        <div className="panel-list board-list">
          {rows.map((ticket) => {
            const closed = isClosedTicket(ticket);
            const running = ticket.activity === "running";
            const Icon = closed ? CircleCheck : running ? LoaderCircle : CircleDot;
            return (
              <a
                className="panel-row"
                key={ticket.id}
                data-ticket={ticket.id}
                data-closed={closed}
                href={formatHash({ projectId, view: "ticket", ticketId: ticket.id })}
              >
                <Icon size={15} className={running ? "ui-spinner" : undefined} aria-hidden="true" />
                <span>{ticket.title}</span>
                <span className="panel-meta">{ticket.id}</span>
              </a>
            );
          })}
        </div>
      </div>
    </div>
  );
}
