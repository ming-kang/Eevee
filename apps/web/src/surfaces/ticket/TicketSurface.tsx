import type { TicketWorker } from "@eevee/protocol";
import { useLayoutEffect, useRef } from "react";
import { HeadingOutline } from "../../heading-outline/HeadingOutline.tsx";
import { collectTicketHeadings } from "../../heading-outline/headings.ts";
import { useDocumentHeadings } from "../../heading-outline/use-headings.ts";
import { useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { useProjectRoute } from "../../router-store.ts";
import { EmptyState } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { WorkersPanel } from "../workers/WorkersPanel.tsx";
import { labels } from "./labels.ts";
import { TicketSelection } from "./TicketSelection.tsx";
import type { TicketTabIds } from "./TicketTopBar.tsx";
import "./ticket.css";

function panelProps(id: string, tabId: string) {
  return { id, role: "tabpanel", "aria-labelledby": tabId, tabIndex: 0 } as const;
}

type Props = SurfaceProps & {
  ids: TicketTabIds;
  inSession: boolean;
  title: string;
  body: string;
  revision: number;
  workers: readonly TicketWorker[];
};

export function TicketSurface({ active, ids, inSession, title, body, revision, workers }: Props) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const t = labels[useLocale()];
  const overview = useRef<HTMLDivElement>(null);
  const workersPanel = useRef<HTMLDivElement>(null);
  const lastRow = useRef<string | undefined>(undefined);
  const prevInSession = useRef(inSession);
  const tab = route.tab ?? "overview";
  const overviewActive = active && !inSession && tab === "overview";
  useScrollMemory(`ticket-overview:${projectId}:${ticketId}`, overview, overviewActive, "start");
  useScrollMemory(
    `ticket-workers:${projectId}:${ticketId}`,
    workersPanel,
    active && !inSession && tab === "workers",
    "start",
  );
  const outlineState = useDocumentHeadings({
    scrollerRef: overview,
    active: overviewActive,
    collect: (panel) => collectTicketHeadings(panel),
    remapKey: body,
  });

  useLayoutEffect(() => {
    const wasInSession = prevInSession.current;
    prevInSession.current = inSession;
    if (!wasInSession || inSession || tab !== "workers") return;
    const panel = workersPanel.current;
    const wid = lastRow.current;
    if (!panel || !wid || panel.hidden || panel.closest("[hidden]")) return;
    const row = panel.querySelector<HTMLElement>(`a[data-worker="${CSS.escape(wid)}"]`);
    if (!row || row.closest("[hidden]") || !row.getClientRects().length) return;
    row.dataset.returnFocus = "true";
    row.focus({ preventScroll: true });
    const detach = () => {
      row.removeEventListener("blur", detach);
      document.removeEventListener("pointerdown", detach, true);
      delete row.dataset.returnFocus;
    };
    row.addEventListener("blur", detach, { once: true });
    document.addEventListener("pointerdown", detach, true);
    return detach;
  }, [inSession, tab]);

  return (
    <div className="td-tab-panels" hidden={inSession}>
      <div className="td-overview-stage" hidden={tab !== "overview"}>
        {outlineState.visible && (
          <HeadingOutline
            items={outlineState.items}
            reading={outlineState.reading}
            size={outlineState.size}
            onJump={outlineState.jumpTo}
            onJumpEnd={outlineState.jumpToBottom}
          />
        )}
        <div
          ref={overview}
          className="td-panel td-overview"
          {...panelProps(ids.overviewPanel, ids.overviewTab)}
          hidden={tab !== "overview"}
        >
          <article className="td-sheet td-reading">
            <h1 className="td-title">{title}</h1>
            {body ? (
              <MarkdownView
                className="td-prose"
                text={body}
                projectId={projectId}
                source={{ ticketId, revision }}
              />
            ) : (
              <EmptyState title={t.empty} />
            )}
          </article>
        </div>
      </div>
      {overviewActive && !route.questionId && (
        <TicketSelection
          key={revision}
          source={{ ticketId, title, revision }}
          projectId={projectId}
          panel={overview}
        />
      )}
      <div
        ref={workersPanel}
        className="td-panel td-workers"
        {...panelProps(ids.workersListPanel, ids.workersTab)}
        hidden={tab !== "workers"}
        onClickCapture={(event) => {
          const row = (event.target as Element).closest<HTMLElement>("a[data-worker]");
          if (row?.dataset.worker) lastRow.current = row.dataset.worker;
        }}
      >
        <div className="td-workers-sheet">
          <WorkersPanel workers={workers} />
        </div>
      </div>
    </div>
  );
}
