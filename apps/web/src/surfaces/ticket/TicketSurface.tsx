import { isClosedTicket, ticketTitle } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { useEffect, useId, useMemo, useRef } from "react";
import { HeadingOutline } from "../../heading-outline/HeadingOutline.tsx";
import { collectTicketHeadings } from "../../heading-outline/headings.ts";
import { useDocumentHeadings } from "../../heading-outline/use-headings.ts";
import { useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { formatHash } from "../../route.ts";
import { getRoute, navigate, useProjectRoute } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import {
  Button,
  EmptyState,
  ErrorBanner,
  errorToast,
  SegmentedControl,
  Spinner,
} from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { WorkersPanel } from "../workers/WorkersPanel.tsx";
import { labels } from "./labels.ts";
import { TicketActions } from "./TicketActions.tsx";
import { TicketSelection } from "./TicketSelection.tsx";
import { pendingQuestions, stripDuplicateHeading } from "./ticket-view.ts";
import "./ticket.css";

function panelProps(id: string) {
  return { id, role: "tabpanel", "aria-labelledby": `${id}-tab`, tabIndex: 0 } as const;
}

export function TicketSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const { ticket, error, loading, refresh } = useTicket(projectId, ticketId, { active });
  const { tickets, questions } = useProject(projectId, { active });
  const t = labels[useLocale()];
  const id = useId();
  const overview = useRef<HTMLDivElement>(null);
  const workers = useRef<HTMLDivElement>(null);
  const hasWorkers = !!ticket?.workers.length;
  const tab = hasWorkers ? (route.tab ?? "overview") : "overview";
  const removed = !!ticket && isApiError(error, "ticket_not_found");
  const ready = active && !!ticket && !removed;
  useScrollMemory(
    `ticket-overview:${projectId}:${ticketId}`,
    overview,
    ready && tab === "overview",
    "start",
  );
  useScrollMemory(
    `ticket-workers:${projectId}:${ticketId}`,
    workers,
    ready && tab === "workers",
    "start",
  );
  const content = ticket?.content ?? "";
  const heading = useMemo(() => ticketTitle(content), [content]);
  const body = useMemo(() => stripDuplicateHeading(content, heading), [content, heading]);
  const outlineState = useDocumentHeadings({
    scrollerRef: overview,
    active: ready && tab === "overview",
    collect: (panel) => collectTicketHeadings(panel),
    remapKey: body,
  });
  const question = useMemo(() => pendingQuestions(questions, ticketId)[0], [questions, ticketId]);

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
  const closed = isClosedTicket(latest);
  const title = heading || summary?.title || ticketId;
  return (
    <div className="td-surface">
      <header className="td-sheet td-nav">
        {hasWorkers && (
          <SegmentedControl
            className="td-tabs"
            semantics="tabs"
            label={t.view}
            value={tab}
            options={[
              {
                value: "overview",
                label: t.overview,
                id: `${id}-overview-tab`,
                controls: `${id}-overview`,
              },
              {
                value: "workers",
                label: t.workers,
                id: `${id}-workers-tab`,
                controls: `${id}-workers`,
              },
            ]}
            onChange={(tab) => navigate({ ...route, tab })}
          />
        )}
        <div className="td-actions">
          {closed ? (
            <span>{t.closed}</span>
          ) : question ? (
            <Button
              className="td-pending"
              size="sm"
              title={question.items[0]?.question}
              onClick={() => navigate({ ...route, questionId: question.id })}
            >
              {t.pending}
            </Button>
          ) : null}
          {active && (
            <TicketActions
              key={formatHash(route)}
              route={route}
              closed={closed}
              updatedAt={latest.updatedAt}
              refresh={refresh}
            />
          )}
        </div>
      </header>
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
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
          {...(hasWorkers ? panelProps(`${id}-overview`) : {})}
          hidden={tab !== "overview"}
        >
          <article className="td-sheet td-reading">
            <h1 className="td-title">{title}</h1>
            {body ? (
              <MarkdownView className="td-prose" text={body} projectId={projectId} />
            ) : (
              <EmptyState title={t.empty} />
            )}
          </article>
        </div>
      </div>
      {ready && tab === "overview" && !route.questionId && (
        <TicketSelection
          key={ticket.revision}
          source={{ ticketId, title, revision: ticket.revision }}
          projectId={projectId}
          panel={overview}
        />
      )}
      {hasWorkers && (
        <div
          ref={workers}
          className="td-panel td-workers"
          {...panelProps(`${id}-workers`)}
          hidden={tab !== "workers"}
        >
          <section className="td-sheet td-reading">
            <h1 className="td-title">{title}</h1>
            <WorkersPanel active={active && tab === "workers"} />
          </section>
        </div>
      )}
    </div>
  );
}
