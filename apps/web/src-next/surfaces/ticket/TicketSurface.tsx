import { ticketTitle } from "@eevee/protocol";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { ErrorBanner, SegmentedControl, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { WorkersPanel } from "../workers/WorkersPanel.tsx";

export function TicketSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId, tab = "overview" } = route;
  const { ticket, error, refresh } = useTicket(projectId, ticketId, { active });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(
    `${projectId}/${ticketId}/overview`,
    scroll,
    active && !!ticket && tab === "overview",
  );
  return (
    <div className="panel-stack">
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
      {!ticket && !error && (
        <div className="panel-inset">
          <Spinner />
        </div>
      )}
      {ticket && (
        <>
          <div className="panel-inset">
            <h1 className="panel-title" style={{ marginBottom: 12 }}>
              {ticketTitle(ticket.content)}
            </h1>
            <SegmentedControl
              label={pickLabel(locale, "工单视图", "Ticket view")}
              value={tab}
              options={[
                { value: "overview", label: pickLabel(locale, "概览", "Overview") },
                {
                  value: "workers",
                  label: pickLabel(locale, "成员", "Workers"),
                  count: ticket.workers.length,
                },
              ]}
              onChange={(tab) => navigate({ ...route, tab })}
            />
          </div>
          {tab === "workers" ? (
            <WorkersPanel active={active} />
          ) : (
            <div
              ref={scroll}
              className="panel-scroll panel-inset panel-prose"
              style={{ paddingTop: 0 }}
            >
              {ticket.content.replace(/^# [^\n]*\n+/, "")}
            </div>
          )}
        </>
      )}
    </div>
  );
}
