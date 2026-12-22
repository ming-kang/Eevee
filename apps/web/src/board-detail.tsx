import {
  formatEeveeRef,
  isClosedTicket,
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type Ticket,
  type TicketSummary,
  type TodoId,
} from "@eevee/protocol";
import {
  ArrowLeft,
  ChevronRight,
  CircleStop,
  Maximize2,
  Minimize2,
  Quote as QuoteIcon,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, type TicketPanel, workerStatusLabel } from "./board.ts";
import { ticketTodoProgress } from "./board-list-core.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import { useProjectSignal } from "./project-events.tsx";
import { mergeTicketDetail } from "./project-events-core.ts";
import type { Annotation, Quote, QuoteAnchor } from "./quote.ts";
import { failureLabels, failureSummary } from "./run-feedback.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import {
  AcceptanceHistory,
  AcceptedWork,
  type DeliveryActions,
  useDelivery,
} from "./ticket-acceptance.tsx";
import { TicketMentions } from "./ticket-mentions.tsx";
import { ReportActions, TicketReports, TicketResultDetails } from "./ticket-results.tsx";
import { TicketStopDialog, TicketTasks } from "./ticket-tasks.tsx";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, CopyButton, ErrorLine } from "./ui.tsx";
import { TicketSession } from "./worker-site.tsx";
import {
  canContinueTicket,
  ticketAttentionWorkers,
  ticketHasReport,
  ticketProgressRows,
  ticketStopRequest,
  workerDisplayName,
} from "./worker-targets.ts";

type BoardDetailProps = {
  projectId: ProjectId;
  ticket: TicketSummary;
  selection: BoardSelection;
  navigate: (next?: BoardSelection) => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: DeliveryActions["openSource"];
  quote: Quote;
  continueWork: (item: Annotation) => void;
  paired: boolean;
  expanded: boolean;
  inactive: boolean;
  start?: ReactNode;
  close: () => void;
  togglePlacement: () => void;
};

const sections = {
  requirements: "Requirements",
  reports: "Reports",
  workers: "All Workers",
  timeline: "Timeline",
  history: "Acceptance history",
  mentions: "Related conversations",
} as const;

function ticketSource(ticket: Ticket, todoId?: TodoId): QuoteAnchor {
  return {
    kind: "ticket",
    ticketId: ticket.id,
    title: ticket.title,
    specVersion: ticket.specVersion,
    ...(todoId && { todoId }),
  };
}

function TicketRequirements({
  ticket,
  quote,
  todoId,
}: {
  ticket: Ticket;
  quote: Quote;
  todoId?: TodoId;
}) {
  const { t } = useI18n();
  const { completed, total } = ticketTodoProgress(ticket);
  const target = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    if (!todoId) return;
    if (!target.current) {
      showToast("Quoted source is unavailable");
      return;
    }
    target.current.focus({ preventScroll: true });
    target.current.scrollIntoView({ block: "center" });
  }, [todoId]);
  return (
    <>
      {ticket.body && (
        <div className="ticket-context-body">
          <Markdown source={ticket.body} />
        </div>
      )}
      {!!total && (
        <section>
          <h3>
            {t("To-dos")} <span>{t("{completed} of {total} done", { completed, total })}</span>
          </h3>
          <ul className="ticket-todos" aria-label={t("To-dos")}>
            {ticket.todos.map((todo) => (
              <li
                key={todo.id}
                data-todo={todo.id}
                data-done={todo.done || undefined}
                tabIndex={-1}
                ref={todo.id === todoId ? target : undefined}
              >
                <label>
                  <input type="checkbox" checked={todo.done} disabled readOnly />
                  <span>{todo.text}</span>
                </label>
                <button
                  className="icon"
                  type="button"
                  title={t("Quote")}
                  aria-label={t("Quote")}
                  onClick={() => quote(todo.text, ticketSource(ticket, todo.id))}
                >
                  <QuoteIcon />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function useTicketDetail(projectId: ProjectId, summary: TicketSummary) {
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

function TicketControls({
  ticket,
  projectId,
  close,
}: {
  ticket: Ticket;
  projectId: ProjectId;
  close: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const active = ticket.status === "running" || ticket.status === "stopping";
  return (
    <>
      <ErrorLine message={action.error} />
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
          <CircleStop />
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
          message={t("Delete this ticket? This can’t be undone.")}
          confirm={t("Delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false);
            void action.run(async () => {
              await api.deleteTicket(projectId, ticket.id, {
                expectedRevision: ticket.revision,
              });
              showToast("Ticket deleted");
              close();
            });
          }}
        />
      )}
    </>
  );
}

function TicketOverview({
  ticket,
  projectId,
  progress,
  questions,
  openQuestion,
  selection,
  navigate,
  open,
  actions,
  quote,
}: Pick<
  BoardDetailProps,
  "projectId" | "quote" | "questions" | "openQuestion" | "selection" | "navigate"
> & {
  ticket: Ticket;
  progress: TicketSummary["workerProgress"];
  open: (panel: TicketPanel) => void;
  actions: DeliveryActions;
}) {
  const { t } = useI18n();
  const workers = ticketProgressRows(ticket, progress);
  const attention = ticketAttentionWorkers(ticket);
  const tasks = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selection.services) return;
    tasks.current?.focus({ preventScroll: true });
    tasks.current?.scrollIntoView({ block: "nearest" });
  }, [selection.services]);
  const available: (keyof typeof sections)[] = isClosedTicket(ticket) ? ["requirements"] : [];
  if (ticketHasReport(ticket)) available.push("reports");
  if (ticket.workers.length) available.push("workers", "timeline");
  if (ticket.closedThrough || ticket.acceptance) available.push("history");
  available.push("mentions");
  return (
    <>
      {questions
        .filter((item) => item.ticketId === ticket.id && item.status === "pending")
        .map((item) => (
          <button
            key={item.id}
            type="button"
            className="ticket-link"
            onClick={() => openQuestion(item.id)}
          >
            {t("Waiting for you")} · {item.items[0]?.question}
            <ChevronRight />
          </button>
        ))}
      {ticket.acceptance && <AcceptedWork overview record={ticket.acceptance} actions={actions} />}
      {!!attention.length && (
        <section className="ticket-attention" data-status={ticket.status}>
          <h3>{t("Needs attention")}</h3>
          {attention.map((worker) => {
            const { failure } = worker;
            const hint = failure && failureLabels(failure.reason, failure.detail)[1];
            return (
              <button
                type="button"
                className="ticket-progress-worker"
                key={worker.id}
                onClick={() => open({ kind: "run", workerId: worker.id })}
              >
                <span className="ticket-progress-heading">
                  {workerDisplayName(worker)}
                  <ChevronRight />
                </span>
                <span className="ticket-attention-reason">
                  {failure ? failureSummary(failure, t) : t(workerStatusLabel(worker))}
                </span>
                {hint && <span className="ticket-progress-text">{t(hint)}</span>}
              </button>
            );
          })}
        </section>
      )}
      {!!workers.length && (
        <section className="ticket-progress">
          <h3>{t("Progress")}</h3>
          {workers.map((worker) => (
            <button
              type="button"
              className="ticket-progress-worker"
              key={worker.workerId}
              onClick={() => open({ kind: "run", workerId: worker.workerId })}
            >
              <span className="ticket-progress-heading">
                {workerDisplayName(worker)}
                <ChevronRight />
              </span>
              <span className="ticket-progress-text">
                {t(workerStatusLabel(worker))}
                {worker.progress && ` · ${worker.progress}`}
              </span>
            </button>
          ))}
        </section>
      )}
      {(ticket.activeTasks > 0 || selection.services) && (
        <div ref={tasks} tabIndex={-1}>
          {ticket.activeTasks > 0 ? (
            <TicketTasks projectId={projectId} ticket={ticket} open={open} />
          ) : (
            <p className="ticket-result-loading">{t("No running services.")}</p>
          )}
        </div>
      )}
      {!isClosedTicket(ticket) && <TicketRequirements ticket={ticket} quote={quote} />}
      <div className="ticket-sections">
        {available.map(
          (section) =>
            section && (
              <button
                key={section}
                type="button"
                className="ticket-worker-link"
                onClick={() => navigate({ id: ticket.id, section })}
              >
                {t(sections[section])}
                <ChevronRight />
              </button>
            ),
        )}
      </div>
    </>
  );
}

export function BoardDetail(props: BoardDetailProps) {
  const {
    projectId,
    ticket: summary,
    selection,
    navigate,
    quote,
    openSource,
    continueWork,
    paired,
    expanded,
    inactive,
    start,
    close,
    togglePlacement,
  } = props;
  const { t } = useI18n();
  const { ticket, error, retry } = useTicketDetail(projectId, summary);
  const { panel, section, delivery, resultFocus } = selection;
  const { record, error: deliveryError } = useDelivery(projectId, ticket, delivery);
  const overview = !section && !delivery && !resultFocus;
  const artifact = delivery?.item ? record?.artifacts?.[delivery.item - 1] : undefined;
  const usage = useTicketUsage(projectId)[summary.id];
  const scope = useRef<HTMLDivElement>(null);
  const reader = useReadingMemory<HTMLDivElement>("ticket-sheet");
  const sheet = useCallback(
    (node: HTMLDivElement | null) => {
      scope.current = node;
      reader(node);
    },
    [reader],
  );
  const back = useRef<HTMLButtonElement>(null);
  const root: BoardSelection = { id: summary.id };
  const actions: DeliveryActions = {
    delivery: (revision, item) => navigate({ ...root, delivery: { revision, item } }),
    report: (workerId) => navigate({ ...root, resultFocus: { workerId, view: "report" } }),
    openSource,
  };
  function open(panel: TicketPanel) {
    navigate({ ...selection, panel, messageFocus: undefined });
  }
  const failed = summary.failedTasks;
  useEffect(() => {
    if (!failed || inactive) return;
    const controller = new AbortController();
    api.markTicketSeen(projectId, summary.id, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [projectId, summary.id, failed, inactive]);
  useLayoutEffect(() => {
    if (inactive || panel) return;
    if (scope.current && !selection.todoId && !selection.services) scope.current.scrollTop = 0;
    if (!selection.services && !selection.todoId) back.current?.focus({ preventScroll: true });
  }, [selection, panel, inactive]);
  const placementLabel = t(expanded ? "Dock to right" : "Expand to center");
  const crumbs: { name: string; target?: BoardSelection }[] = [
    { name: t("Board") },
    { name: ticket?.title ?? summary.title, target: root },
  ];
  if (delivery) {
    crumbs.push({
      name: t("Delivery"),
      target: { ...root, delivery: { revision: delivery.revision } },
    });
    if (delivery.item)
      crumbs.push({ name: artifact?.title ?? t("Delivery item"), target: { ...root, delivery } });
  } else if (resultFocus) {
    crumbs.push(
      resultFocus.view === "report"
        ? { name: t("Reports"), target: { ...root, section: "reports" } }
        : { name: t("Timeline"), target: { ...root, section: "timeline" } },
      { name: resultFocus.workerId, target: { ...root, resultFocus } },
    );
  } else if (section) {
    crumbs.push({ name: t(sections[section]), target: { ...root, section } });
  }
  const heading = crumbs.at(-1)?.name;
  if (panel) {
    if (!section && !resultFocus)
      crumbs.push({ name: t("All Workers"), target: { ...root, section: "workers" } });
    crumbs.push({
      name: panel.kind === "record" ? t("Execution record") : panel.workerId,
    });
  }
  const path = (
    <nav className="ticket-path" aria-label={t("Board detail")}>
      {crumbs.map(({ name, target }, index) => (
        <span key={JSON.stringify([target, name])}>
          {index > 0 && <ChevronRight />}
          {index === crumbs.length - 1 ? (
            <span aria-current="page" title={name}>
              {name}
            </span>
          ) : (
            <button type="button" title={name} onClick={() => navigate(target)}>
              {name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );

  function content(ticket: Ticket) {
    if (delivery) {
      if (deliveryError || record === null)
        return <ErrorLine message={deliveryError || t("This delivery item is unavailable.")} />;
      return record ? (
        <AcceptedWork record={record} item={delivery.item} actions={actions} />
      ) : (
        <p className="ticket-result-loading">{t("Loading…")}</p>
      );
    }
    if (resultFocus)
      return (
        <TicketResultDetails
          key={resultFocus.workerId}
          projectId={projectId}
          ticketId={ticket.id}
          {...resultFocus}
          currentSpecVersion={ticket.specVersion}
        />
      );
    switch (section) {
      case "requirements":
        return <TicketRequirements ticket={ticket} quote={quote} todoId={selection.todoId} />;
      case "reports":
        return <TicketReports projectId={projectId} ticketId={ticket.id} />;
      case "history":
        return <AcceptanceHistory projectId={projectId} ticket={ticket} actions={actions} />;
      case "timeline":
        return <TicketTimeline projectId={projectId} ticket={ticket} open={open} />;
      case "mentions":
        return (
          <TicketMentions
            projectId={projectId}
            ticket={ticket}
            openMessage={(conversationId, key) =>
              openSource({ kind: "message", conversationId, key })
            }
          />
        );
      case "workers":
        return (
          <div>
            {ticket.workers.map((worker) => (
              <button
                key={worker.id}
                className="ticket-worker-link"
                type="button"
                onClick={() => open({ kind: "run", workerId: worker.id })}
              >
                <span className="truncate">{workerDisplayName(worker)}</span>
                <span className="ticket-status">{t(workerStatusLabel(worker))}</span>
              </button>
            ))}
          </div>
        );
      default:
        return (
          <TicketOverview
            {...props}
            ticket={ticket}
            actions={actions}
            progress={summary.workerProgress}
            open={open}
          />
        );
    }
  }

  return (
    <section
      className="pane board-detail"
      data-expanded={expanded}
      data-paired={paired || undefined}
      data-panel={ticket && panel?.kind}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="pane ticket-sheet" inert={!!ticket && !!panel && !paired}>
        <header className={expanded || paired ? "bar board-detail-tools" : "board-detail-tools"}>
          {start}
          <button
            ref={back}
            type="button"
            className="icon"
            aria-label={t("Back")}
            title={t("Back")}
            onClick={close}
          >
            <ArrowLeft />
          </button>
          {path}
          {ticket && !resultFocus && (
            <CopyButton
              label="Copy link"
              successToast="Link copied"
              getText={() =>
                formatEeveeRef({ kind: "ticket", projectId, ticketId: ticket.id, ...delivery })
              }
            />
          )}
          {ticket && overview && (
            <TicketControls ticket={ticket} projectId={projectId} close={close} />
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
        <ErrorLine message={error} />
        {error && (
          <button type="button" className="button self-start" onClick={retry}>
            {t("Retry")}
          </button>
        )}
        <div ref={sheet} className="ticket-sheet-scroll scroll">
          <div className="board-detail-title">
            {overview && <TicketStateIcon status={summary.status} />}
            <div className="board-detail-heading">
              <h2>{heading}</h2>
              {overview && (
                <div className="board-detail-meta">
                  <TicketStatus status={summary.status} />
                  <TicketUsageBadge usage={usage} detailed />
                  {ticket && (
                    <button
                      type="button"
                      className="ticket-link"
                      onClick={() => quote(ticket.title, ticketSource(ticket))}
                    >
                      <QuoteIcon />
                      {t("Quote ticket")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="board-context">
            {ticket ? (
              <ReportActions
                value={{
                  open,
                  quote,
                  report: (workerId, view) =>
                    navigate({ ...root, resultFocus: { workerId, view } }),
                  file: (path, at, workerId) => {
                    const workspace = ticket.workers.find((worker) => worker.id === workerId)?.cwd;
                    openSource(
                      { kind: "file", path, ...(workspace && { workspace }) },
                      undefined,
                      at,
                    );
                  },
                }}
              >
                {content(ticket)}
                {canContinueTicket(ticket) && overview && (
                  <button
                    type="button"
                    className="button justify-self-start"
                    onClick={() =>
                      continueWork({ source: ticketSource(ticket), excerpt: ticket.title })
                    }
                  >
                    {t("Continue this work")}
                  </button>
                )}
              </ReportActions>
            ) : (
              !error && <p className="ticket-result-loading">{t("Loading…")}</p>
            )}
          </div>
        </div>
        {ticket && !inactive && (
          <SelectionQuote
            scope={scope}
            quote={quote}
            format={(range, text) => {
              const node = range.startContainer;
              const element = node instanceof Element ? node : node.parentElement;
              if (resultFocus && element?.closest(".ticket-result-body"))
                return {
                  text,
                  source: { kind: "report", ticketId: ticket.id, workerId: resultFocus.workerId },
                };
              if (delivery || element?.closest(".ticket-acceptance")) {
                const revision = delivery?.revision ?? ticket.acceptance?.revision;
                if (revision)
                  return {
                    text,
                    source: {
                      kind: "delivery",
                      ticketId: ticket.id,
                      revision,
                      item: delivery?.item,
                    },
                  };
              }
              return {
                text,
                source: ticketSource(
                  ticket,
                  ticket.todos.find(
                    (todo) =>
                      todo.id === element?.closest<HTMLElement>("[data-todo]")?.dataset.todo,
                  )?.id,
                ),
              };
            }}
          />
        )}
      </div>
      {ticket && panel && (
        <TicketSession
          projectId={projectId}
          ticket={ticket}
          panel={panel}
          path={paired ? undefined : path}
          messageFocus={selection.messageFocus}
          setPanel={(next) => (next ? open(next) : close())}
          inactive={inactive}
          quote={quote}
        />
      )}
    </section>
  );
}
