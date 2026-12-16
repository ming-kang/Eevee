import { isClosedTicket, type Ticket, type TicketSummary } from "@eevee/protocol";
import {
  ArrowLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Plus,
  RotateCcw,
  Square,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, TICKET_STATUS_LABELS, type TicketPanel } from "./board.ts";
import { ticketTodoProgress } from "./board-list-core.ts";
import { TicketStatus, TicketToggle } from "./board-shared.tsx";
import { newWorkerDraftKey, ticketDraftKey, workerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useProjectSignal } from "./project-events.tsx";
import { mergeTicketDetail } from "./project-events-core.ts";
import { AcceptanceHistory, AcceptedWork } from "./ticket-acceptance.tsx";
import { TicketComposer } from "./ticket-composer.tsx";
import { ReportActions, TicketReports } from "./ticket-results.tsx";
import { TicketStopDialog, TicketTasks } from "./ticket-tasks.tsx";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import { discardDraft } from "./use-draft.ts";
import { TicketSession } from "./worker-site.tsx";
import { ticketProgressRows, ticketStopRequest, workerDisplayName } from "./worker-targets.ts";

function TicketTodos({ ticket }: { ticket: Ticket }) {
  const { t } = useI18n();
  const { completed, total } = ticketTodoProgress(ticket);
  if (!total) return null;
  return (
    <section>
      <h3>
        {t("To-dos")} <span>{t("{completed} of {total} done", { completed, total })}</span>
      </h3>
      <ul className="ticket-todos" aria-label={t("To-dos")}>
        {ticket.todos.map((todo) => (
          <li key={todo.id} data-done={todo.done || undefined}>
            <label>
              <input type="checkbox" checked={todo.done} disabled readOnly />
              <span>{todo.text}</span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

type BoardDetailProps = {
  projectId: string;
  resultFocus?: BoardSelection["resultFocus"];
  services?: true;
  panel?: TicketPanel;
  setPanel: (panel?: TicketPanel) => void;
  paired: boolean;
  expanded: boolean;
  inactive: boolean;
  start?: ReactNode;
  close: () => void;
  togglePlacement: () => void;
  quote: (text: string) => void;
};

function useTicketDetail(projectId: string, summary: TicketSummary) {
  const load = useCallback(
    async (signal: AbortSignal) => (await api.getTicket(projectId, summary.id, signal)).ticket,
    [projectId, summary.id],
  );
  const [refresh, setRefresh] = useState(0);
  useProjectSignal((signal) => {
    if (signal.type === "snapshot") setRefresh((value) => value + 1);
  });
  const { data, error } = useQuery(load, summary.revision + refresh);
  return {
    ticket: data && mergeTicketDetail(summary, data),
    error,
    retry: () => setRefresh((value) => value + 1),
  };
}

function TicketSection({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="ticket-section">
      <button
        type="button"
        className="ticket-disclosure"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight aria-hidden="true" />
        {label}
      </button>
      {open && children}
    </section>
  );
}

function TicketBody({
  projectId,
  ticket,
  progress,
  open,
  resultFocus,
  services,
  quote,
}: {
  projectId: string;
  ticket: Ticket;
  progress: TicketSummary["workerProgress"];
  open: (panel: TicketPanel) => void;
  resultFocus?: BoardSelection["resultFocus"];
  services?: true;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const workers = ticketProgressRows(ticket, progress);
  const tasks = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (services) {
      tasks.current?.focus({ preventScroll: true });
      tasks.current?.scrollIntoView({ block: "nearest" });
    }
  }, [services]);
  return (
    <ReportActions value={{ open, quote }}>
      {ticket.acceptance && (
        <AcceptedWork
          key={ticket.acceptance.revision}
          projectId={projectId}
          ticket={ticket}
          record={ticket.acceptance}
        />
      )}
      {ticket.body && (
        <div className="ticket-context-body">
          <Markdown source={ticket.body} />
        </div>
      )}
      {workers.length > 0 && (
        <section className="ticket-progress" aria-label={t("Progress")}>
          <h3>{t("Progress")}</h3>
          {workers.map((worker) => (
            <button
              type="button"
              className="ticket-progress-worker"
              key={worker.conversationId}
              onClick={() => open({ kind: "run", conversationId: worker.conversationId })}
            >
              <span className="ticket-progress-heading">
                {workerDisplayName(worker)} <ChevronRight aria-hidden="true" />
              </span>
              <span className="ticket-progress-text">
                {worker.progress ?? t(TICKET_STATUS_LABELS[worker.status])}
              </span>
            </button>
          ))}
        </section>
      )}
      {(ticket.activeTasks > 0 || services) && (
        <div ref={tasks} tabIndex={-1}>
          {ticket.activeTasks > 0 ? (
            <TicketTasks projectId={projectId} ticket={ticket} open={open} />
          ) : (
            <p className="ticket-result-loading">{t("No running services.")}</p>
          )}
        </div>
      )}
      <TicketTodos ticket={ticket} />
      {(ticket.workers.length > 0 || resultFocus) && (
        <TicketReports
          projectId={projectId}
          ticketId={ticket.id}
          currentSpecVersion={ticket.specVersion}
          focus={resultFocus}
        />
      )}
      <div className="ticket-sections">
        {ticket.workers.length > 0 && (
          <TicketSection label={t("All Workers")}>
            {ticket.workers.map((worker) => (
              <button
                type="button"
                key={worker.conversationId}
                className="ticket-worker-link"
                onClick={() => open({ kind: "run", conversationId: worker.conversationId })}
              >
                <span className="truncate">{workerDisplayName(worker)}</span>
                <span className="ticket-status" data-status={worker.status}>
                  {t(TICKET_STATUS_LABELS[worker.status])}
                </span>
              </button>
            ))}
          </TicketSection>
        )}
        {(ticket.closedThrough || ticket.acceptance) && (
          <TicketSection label={t("Acceptance history")}>
            <AcceptanceHistory projectId={projectId} ticket={ticket} />
          </TicketSection>
        )}
        {ticket.workers.length > 0 && (
          <TicketSection label={t("Timeline")}>
            <TicketTimeline projectId={projectId} ticket={ticket} open={open} />
          </TicketSection>
        )}
      </div>
    </ReportActions>
  );
}

export function BoardDetail({
  projectId,
  ticket: summary,
  expanded,
  inactive,
  start,
  close,
  togglePlacement,
  quote,
  resultFocus,
  services,
  panel,
  setPanel,
  paired,
}: BoardDetailProps & { ticket: TicketSummary }) {
  const { t } = useI18n();
  const { ticket, error, retry } = useTicketDetail(projectId, summary);
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const usage = useTicketUsage(projectId)[summary.id];
  const { data: settings } = useQuery(api.getSettings, 0, true, {
    cacheKey: "settings",
    staleTimeMs: 30000,
  });
  const defaultRouterModel = settings?.models?.router ?? undefined;
  const defaultWorkerModel = settings?.models?.worker ?? defaultRouterModel;
  const back = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLElement>(null);
  const open = (next: TicketPanel) => {
    if (document.activeElement instanceof HTMLElement) origin.current = document.activeElement;
    setPanel(next);
  };
  useLayoutEffect(() => {
    if (panel || inactive) return;
    const previous = origin.current;
    if (previous) {
      origin.current = null;
      (previous.isConnected ? previous : back.current)?.focus({ preventScroll: true });
    }
  }, [panel, inactive]);
  useLayoutEffect(() => {
    if (!resultFocus && !services) back.current?.focus({ preventScroll: true });
  }, [resultFocus, services]);
  const failed = summary.failedTasks;
  useEffect(() => {
    if (!failed || inactive) return;
    const controller = new AbortController();
    api.markTicketSeen(projectId, summary.id, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [projectId, summary.id, failed, inactive]);
  const active = summary.status === "running" || summary.status === "stopping";
  const backLabel = t(expanded ? "Back to Router" : "Back to Board");
  const placementLabel = t(expanded ? "Dock to right" : "Expand to center");
  return (
    <section
      className="pane board-detail"
      data-expanded={expanded}
      data-paired={paired || undefined}
      data-panel={panel?.kind}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="pane ticket-sheet" inert={!!panel && !paired}>
        <header className={expanded || paired ? "bar board-detail-tools" : "board-detail-tools"}>
          {start}
          <button
            ref={back}
            type="button"
            className="icon"
            aria-label={backLabel}
            title={backLabel}
            onClick={close}
          >
            <ArrowLeft />
          </button>
          <div className="grow" />
          {ticket && (
            <>
              {isClosedTicket(ticket) ? (
                <button
                  type="button"
                  className="button ticket-new"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await api.updateTicket(projectId, ticket.id, {
                        status: "draft",
                        expectedRevision: ticket.revision,
                      });
                      retry();
                    })
                  }
                >
                  <RotateCcw />
                  {t("Reopen ticket")}
                </button>
              ) : (
                <button
                  type="button"
                  className="button ticket-new"
                  disabled={ticket.status === "stopping"}
                  onClick={() => open({ kind: "new" })}
                >
                  <Plus />
                  {t("New Worker")}
                </button>
              )}
              {!active && ticket.activeTasks === 0 && (
                <button
                  type="button"
                  className="icon"
                  title={t("Delete ticket")}
                  aria-label={t("Delete ticket")}
                  disabled={action.busy}
                  onClick={() => setConfirmingDelete(true)}
                >
                  <Trash2 />
                </button>
              )}
              {ticketStopRequest(ticket) && (
                <button
                  type="button"
                  className="icon"
                  title={t("Stop entire ticket")}
                  aria-label={t("Stop entire ticket")}
                  onClick={() => setConfirmingStop(true)}
                >
                  <Square />
                </button>
              )}
              {confirmingStop && (
                <TicketStopDialog
                  projectId={projectId}
                  ticket={ticket}
                  onClose={() => setConfirmingStop(false)}
                />
              )}
              {confirmingDelete && (
                <ConfirmDialog
                  title={t("Delete ticket")}
                  message={t("Delete this ticket?")}
                  confirm={t("Delete")}
                  onClose={() => setConfirmingDelete(false)}
                  onConfirm={() => {
                    setConfirmingDelete(false);
                    void action.run(async () => {
                      await api.deleteTicket(projectId, ticket.id, {
                        expectedRevision: ticket.revision,
                      });
                      discardDraft(ticketDraftKey(projectId, ticket.id));
                      discardDraft(newWorkerDraftKey(projectId, ticket.id));
                      for (const worker of ticket.workers)
                        discardDraft(workerDraftKey(projectId, ticket.id, worker.conversationId));
                      showToast("Ticket deleted");
                      close();
                    });
                  }}
                />
              )}
            </>
          )}
          {!paired && (
            <button
              type="button"
              className="icon"
              aria-label={placementLabel}
              title={placementLabel}
              onClick={togglePlacement}
            >
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </button>
          )}
        </header>
        <ErrorLine message={action.error || error} />
        {error && (
          <button type="button" className="button self-start" onClick={retry}>
            {t("Retry")}
          </button>
        )}
        <div className="ticket-sheet-scroll scroll">
          <div className="board-detail-title">
            <TicketToggle ticket={summary} projectId={projectId} action={action} />
            <div className="board-detail-heading">
              <h2>{summary.title}</h2>
              <div className="board-detail-meta">
                <TicketStatus status={summary.status} />
                <TicketUsageBadge usage={usage} detailed />
              </div>
            </div>
          </div>
          <div className="board-context">
            {ticket ? (
              <TicketBody
                projectId={projectId}
                ticket={ticket}
                progress={summary.workerProgress}
                open={open}
                quote={quote}
                resultFocus={resultFocus}
                services={services}
              />
            ) : (
              !error && <p className="ticket-result-loading">{t("Loading…")}</p>
            )}
          </div>
        </div>
        {ticket && (
          <TicketComposer
            projectId={projectId}
            ticket={ticket}
            recipient={{ kind: "router" }}
            inactive={inactive || (!!panel && !paired)}
            fallbackModel={defaultRouterModel}
          />
        )}
      </div>
      {ticket && panel && (
        <TicketSession
          projectId={projectId}
          ticket={ticket}
          panel={panel}
          setPanel={setPanel}
          defaultWorkerModel={defaultWorkerModel}
          inactive={inactive}
          quote={quote}
        />
      )}
    </section>
  );
}
