import {
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  repliedWorkers,
  stuckWorkers,
  type Ticket,
  type TicketSummary,
  type TicketWorker,
  type TodoId,
} from "@eevee/protocol";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleStop,
  ListChecks,
  MessageSquareText,
  Trash2,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import {
  type BoardSelection,
  idlePhase,
  nextTicketTab,
  TICKET_TABS,
  type TicketPanel,
  type TicketTab,
  ticketAnchor,
  ticketStatusLabel,
  workerStatusLabel,
} from "./board.ts";
import { ticketTodoProgress } from "./board-list-core.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { CopyButton } from "./copy-button.tsx";
import { duration } from "./duration.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import { useProjectSignal } from "./project-events.tsx";
import { mergeTicketDetail } from "./project-events-core.ts";
import type { Annotation, Quote } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import {
  AcceptanceHistory,
  AcceptedWork,
  type DeliveryActions,
  useDelivery,
} from "./ticket-acceptance.tsx";
import { setTicketAside } from "./ticket-aside.ts";
import { TicketFold } from "./ticket-fold.tsx";
import { TicketMentions } from "./ticket-mentions.tsx";
import { ReportActions, TicketResultDetails } from "./ticket-results.tsx";
import { TicketStopDialog, TicketTasks } from "./ticket-tasks.tsx";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { TicketWorkers } from "./ticket-workers.tsx";
import { showError } from "./toast.ts";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import { useOpenedFinish } from "./use-finished-reads.ts";
import { TicketSession } from "./worker-site.tsx";
import {
  canContinueTicket,
  ticketProgressRows,
  ticketStopRequest,
  workerDisplayName,
  workerFailureSettings,
  workerHasReport,
} from "./worker-targets.ts";
import { ChangesContext } from "./workspace-changes.ts";

type BoardDetailProps = {
  projectId: ProjectId;
  ticket: TicketSummary;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: DeliveryActions["openSource"];
  quote: Quote;
  continueWork: (item: Annotation) => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  close: () => void;
  forget: () => void;
  neighbors: { readonly previous?: TicketSummary; readonly next?: TicketSummary };
};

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
  const target = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    if (!todoId) return;
    if (!target.current) {
      showError("Quoted source is unavailable");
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
      {ticket.todos.length > 0 && (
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
                title={t("Ask Router")}
                aria-label={t("Ask Router")}
                onClick={() => quote(todo.text, ticketAnchor(ticket, todo.id))}
              >
                <MessageSquareText />
              </button>
            </li>
          ))}
        </ul>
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
  deleted,
}: {
  ticket: Ticket;
  projectId: ProjectId;
  deleted: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const stop = ticketStopRequest(ticket);
  const active =
    ticket.status === "running" ||
    ticket.status === "stopping" ||
    ticket.status === "review" ||
    stop !== undefined;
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
      {stop && (
        <button
          type="button"
          className="icon"
          title={t("Stop ticket")}
          aria-label={t("Stop ticket")}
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
          title={t("Delete “{name}”?", { name: ticket.title })}
          message={t("This can’t be undone.")}
          confirm={t("Delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false);
            void action.run(async () => {
              await api.deleteTicket(projectId, ticket.id, {
                expectedRevision: ticket.revision,
              });
              deleted();
            });
          }}
        />
      )}
    </>
  );
}

function TicketTabs({
  id,
  current,
  select,
}: {
  id: string;
  current: TicketTab;
  select: (tab: TicketTab) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="ticket-tabs" role="tablist" aria-label={t("Board detail")}>
      {(Object.keys(TICKET_TABS) as TicketTab[]).map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          id={`${id}-${tab}`}
          aria-controls={`${id}-panel`}
          aria-selected={tab === current}
          tabIndex={tab === current ? 0 : -1}
          onClick={() => select(tab)}
          onKeyDown={(event) => {
            const next = nextTicketTab(event.key, tab);
            if (!next) return;
            event.preventDefault();
            document.getElementById(`${id}-${next}`)?.focus();
            select(next);
          }}
        >
          {t(TICKET_TABS[tab])}
        </button>
      ))}
    </div>
  );
}

function TicketAttention({
  projectId,
  ticket,
  workers,
  open,
  openSettings,
  resume,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  workers: TicketWorker[];
  open: (panel: TicketPanel) => void;
  openSettings: BoardDetailProps["openSettings"];
  resume: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section
      className="ticket-attention"
      data-status={ticket.status}
      aria-label={t(ticket.aside ? "Set aside" : "Needs attention")}
    >
      {workers.map((worker) => {
        const { failure } = worker;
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
              {failure
                ? failureSummary(failure, t)
                : (worker.replySummary ?? t(workerStatusLabel(worker)))}
            </span>
          </button>
        );
      })}
      <div className="ticket-attention-actions">
        {workerFailureSettings(workers).map(({ section, provider }) => (
          <button
            type="button"
            className="button"
            key={`${section}:${provider}`}
            onClick={() => openSettings(section, provider)}
          >
            {t(section === "providers" ? "Open provider settings" : "Open model settings")}
          </button>
        ))}
        {resume}
        <button
          type="button"
          className="button"
          onClick={() => void setTicketAside(projectId, ticket.id, !ticket.aside)}
        >
          {t(ticket.aside ? "Put back" : "Set aside")}
        </button>
      </div>
    </section>
  );
}

function TicketOverview({
  ticket,
  projectId,
  progress,
  selection,
  open,
  actions,
  quote,
  continueWork,
  openSettings,
}: Pick<BoardDetailProps, "projectId" | "quote" | "selection" | "continueWork" | "openSettings"> & {
  ticket: Ticket;
  progress: TicketSummary["workerProgress"];
  open: (panel: TicketPanel) => void;
  actions: DeliveryActions;
}) {
  const { t } = useI18n();
  const workers = ticketProgressRows(ticket, progress);
  const phase = idlePhase({ status: ticket.status, workerProgress: progress });
  const ticketLabel = ticketStatusLabel({ status: ticket.status, phase });
  const attention = stuckWorkers(ticket);
  const replied = repliedWorkers(ticket).toReversed();
  const tasks = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selection.tasks) return;
    tasks.current?.focus({ preventScroll: true });
    tasks.current?.scrollIntoView({ block: "nearest" });
  }, [selection.tasks]);
  const requirements = (
    <TicketRequirements ticket={ticket} quote={quote} todoId={selection.todoId} />
  );
  const resume = canContinueTicket(ticket) && (
    <button
      type="button"
      className="button justify-self-start"
      onClick={() => continueWork({ source: ticketAnchor(ticket), excerpt: ticket.title })}
    >
      {t("Continue this work")}
    </button>
  );
  return (
    <>
      {attention.length ? (
        <TicketAttention
          projectId={projectId}
          ticket={ticket}
          workers={attention}
          open={open}
          openSettings={openSettings}
          resume={resume}
        />
      ) : (
        ticket.status !== "done" && resume
      )}
      {ticket.acceptance && (
        <AcceptedWork ticket={ticket} record={ticket.acceptance} actions={actions} />
      )}
      {ticket.status === "done" && resume}
      {!!replied.length && (
        <section className="ticket-progress" aria-label={t("Latest replies")}>
          {replied.map((worker) => (
            <button
              type="button"
              className="ticket-progress-worker"
              key={worker.id}
              onClick={() =>
                workerHasReport(worker)
                  ? actions.report(worker.id)
                  : open({ kind: "run", workerId: worker.id })
              }
            >
              <span className="ticket-progress-heading">
                {workerDisplayName(worker)}
                <ChevronRight />
              </span>
              <span className="ticket-progress-text">
                {[t(workerStatusLabel(worker)), worker.replySummary].filter(Boolean).join(" · ")}
              </span>
            </button>
          ))}
        </section>
      )}
      {!!workers.length && (
        <section className="ticket-progress" aria-label={t("Progress")}>
          {workers.map((worker) => {
            const label = workerStatusLabel(worker);
            const note = [label !== ticketLabel && t(label), worker.progress].filter(Boolean);
            return (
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
                {note.length > 0 && (
                  <span className="ticket-progress-text">{note.join(" · ")}</span>
                )}
              </button>
            );
          })}
        </section>
      )}
      {(ticket.activeTasks > 0 || selection.tasks) && (
        <div ref={tasks} tabIndex={-1}>
          {ticket.activeTasks > 0 ? (
            <TicketTasks projectId={projectId} ticket={ticket} open={open} />
          ) : (
            <p className="ticket-result-loading loading">{t("No background tasks.")}</p>
          )}
        </div>
      )}
      {ticket.status !== "done" && requirements}
      <div className="ticket-folds">
        {ticket.status === "done" && (ticket.body || ticket.todos.length > 0) && (
          <TicketFold
            id={`requirements:${ticket.id}`}
            title={t("Requirements")}
            initiallyOpen={!!selection.todoId}
          >
            {requirements}
          </TicketFold>
        )}
        {(ticket.closedThrough || ticket.acceptance) && (
          <AcceptanceHistory projectId={projectId} ticket={ticket} actions={actions} />
        )}
        <TicketFold id={`mentions:${ticket.id}`} title={t("Related conversations")}>
          <TicketMentions
            projectId={projectId}
            ticket={ticket}
            openMessage={(conversationId, key) =>
              actions.openSource({ kind: "message", conversationId, key })
            }
          />
        </TicketFold>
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
    questions,
    openQuestion,
    quote,
    openSource,
    openSettings,
    inactive,
    close,
    forget,
    neighbors,
  } = props;
  const { t } = useI18n();
  const id = useId();
  const findChange = useContext(ChangesContext);
  const { ticket, error, retry } = useTicketDetail(projectId, summary);
  const { panel, section, delivery, resultFocus } = selection;
  const { record, error: deliveryError } = useDelivery(projectId, ticket, delivery);
  const tabbed = !delivery && !resultFocus;
  const tab: TicketTab = section ?? "overview";
  const usage = useTicketUsage(projectId)[summary.id];
  const pending = questions.filter(
    (item) => item.ticketId === summary.id && item.status === "pending",
  );
  const waitingForUser = pending.length > 0;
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
  function open(next: TicketPanel) {
    navigate({ ...selection, panel: next, messageFocus: undefined }, !panel);
  }
  function closePanel() {
    navigate({ ...root, section }, false);
  }
  function selectTab(next: TicketTab) {
    if (next === tab) return;
    scope.current?.scrollTo({ top: 0 });
    navigate({ ...root, section: next === "overview" ? undefined : next, panel }, false);
  }
  const failed = summary.failedTasks;
  const [failures, setFailures] = useState(failed);
  if (failed > failures) setFailures(failed);
  useOpenedFinish(projectId, summary, !inactive);
  useEffect(() => {
    if (!failed || inactive) return;
    const controller = new AbortController();
    api.markTicketSeen(projectId, summary.id, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [projectId, summary.id, failed, inactive]);
  useLayoutEffect(() => {
    if (inactive || panel || selection.todoId || selection.tasks) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest("dialog[open]")) return;
    const inSheet = active instanceof HTMLElement && Boolean(scope.current?.contains(active));
    if (!inSheet && active !== document.body && active !== null) return;
    if (scope.current) scope.current.scrollTop = 0;
    if (
      inSheet &&
      (active.role === "tab" ||
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        active.isContentEditable)
    )
      return;
    back.current?.focus({ preventScroll: true });
  }, [selection, panel, inactive]);
  const title = ticket?.title ?? summary.title;
  const todos = ticketTodoProgress(summary);
  const nextTodo = summary.todos.find(({ done }) => !done) ?? summary.todos[0];
  const took =
    summary.acceptance && ticket?.workers.length
      ? summary.acceptance.at - Math.min(...ticket.workers.map(({ startedAt }) => startedAt))
      : undefined;
  const reported = ticket?.workers.find((worker) => worker.id === resultFocus?.workerId);
  const heading = delivery
    ? ((delivery.item && record?.artifacts?.[delivery.item - 1]?.title) ??
      t(delivery.item ? "Delivery item" : "Delivery"))
    : resultFocus
      ? reported
        ? workerDisplayName(reported)
        : resultFocus.workerId
      : title;

  function content(ticket: Ticket) {
    if (delivery) {
      if (deliveryError || record === null)
        return <ErrorLine message={deliveryError || t("This delivery item is unavailable.")} />;
      return record ? (
        <AcceptedWork ticket={ticket} record={record} item={delivery.item} actions={actions} />
      ) : (
        <p className="ticket-result-loading loading">{t("Loading…")}</p>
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
      case "workers":
        return (
          <TicketWorkers
            projectId={projectId}
            ticket={ticket}
            current={panel?.workerId}
            open={open}
            report={actions.report}
          />
        );
      case "timeline":
        return <TicketTimeline projectId={projectId} ticket={ticket} open={open} />;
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
      data-panel={ticket && panel?.kind}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="pane ticket-sheet">
        <header className="board-detail-tools">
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
          {tabbed ? (
            <span className="ticket-origin">{summary.id}</span>
          ) : (
            <button
              type="button"
              className="ticket-origin"
              title={title}
              onClick={() => navigate(root)}
            >
              {title}
            </button>
          )}
          {tabbed &&
            (
              [
                ["Previous ticket", neighbors.previous, ChevronUp],
                ["Next ticket", neighbors.next, ChevronDown],
              ] as const
            ).map(([label, target, Icon]) => (
              <button
                key={label}
                type="button"
                className="icon"
                aria-label={t(label)}
                title={target ? `${t(label)}\n${target.title}` : t(label)}
                disabled={!target}
                onClick={() => target && navigate({ id: target.id, section }, false)}
              >
                <Icon />
              </button>
            ))}
          {ticket && tabbed && (
            <button
              type="button"
              className="icon"
              title={t("Ask Router")}
              aria-label={t("Ask Router")}
              onClick={() => quote(ticket.title, ticketAnchor(ticket))}
            >
              <MessageSquareText />
            </button>
          )}
          {ticket && (
            <CopyButton
              label="Copy link"
              text={webLink(ticketAddress(projectId, { id: ticket.id, delivery, resultFocus }))}
            />
          )}
          {ticket && tabbed && (
            <TicketControls ticket={ticket} projectId={projectId} deleted={forget} />
          )}
        </header>
        <ErrorLine message={error} />
        {error && (
          <button type="button" className="button self-start" onClick={retry}>
            {t("Retry")}
          </button>
        )}
        <div ref={sheet} className="ticket-sheet-scroll scroll">
          <div className="ticket-sheet-measure">
            <div className="board-detail-title">
              {tabbed && (
                <TicketStateIcon
                  status={summary.status}
                  waitingForUser={waitingForUser}
                  phase={idlePhase(summary)}
                />
              )}
              <div className="board-detail-heading">
                <h2>{heading}</h2>
                {tabbed && (
                  <div className="board-detail-meta">
                    <TicketStatus
                      status={summary.status}
                      waitingForUser={waitingForUser}
                      phase={idlePhase(summary)}
                    />
                    <RelativeTime at={summary.updatedAt} />
                    {took !== undefined && (
                      <span>{t("Took {duration}", { duration: duration(took) })}</span>
                    )}
                    {todos.total > 0 && summary.status !== "done" && (
                      <button
                        type="button"
                        className="ticket-link"
                        aria-label={`${t("To-dos")} ${todos.completed}/${todos.total}`}
                        onClick={() => navigate({ ...root, todoId: nextTodo?.id })}
                      >
                        <ListChecks />
                        {todos.completed}/{todos.total}
                      </button>
                    )}
                    <TicketUsageBadge usage={usage} detailed />
                  </div>
                )}
              </div>
            </div>
            {tabbed && waitingForUser && (
              <div className="ticket-questions">
                {pending.map((item) => (
                  <button key={item.id} type="button" onClick={() => openQuestion(item.id)}>
                    <span>{item.items[0]?.question}</span>
                    <span className="ticket-question-answer">
                      {t("Answer")}
                      <ChevronRight />
                    </span>
                  </button>
                ))}
              </div>
            )}
            {tabbed && failures > 0 && tab !== "timeline" && (
              <button
                type="button"
                className="ticket-failures"
                onClick={() => {
                  setFailures(0);
                  selectTab("timeline");
                }}
              >
                {t("{count} background tasks failed", { count: failures })}
                <ChevronRight />
              </button>
            )}
            {tabbed && <TicketTabs id={id} current={tab} select={selectTab} />}
            <div
              className="board-context"
              {...(tabbed && {
                role: "tabpanel",
                id: `${id}-panel`,
                "aria-labelledby": `${id}-${tab}`,
              })}
            >
              {ticket ? (
                <ReportActions
                  value={{
                    open,
                    quote,
                    report: (workerId, view) =>
                      navigate({ ...root, resultFocus: { workerId, view } }),
                    change: (path, workerId) =>
                      findChange(path, ticket.workers.find(({ id }) => id === workerId)?.cwd)
                        ?.entry,
                    file: (path, at, workerId) => {
                      const workspace = ticket.workers.find(
                        (worker) => worker.id === workerId,
                      )?.cwd;
                      openSource(
                        { kind: "file", path, diff: true, ...(workspace && { workspace }) },
                        undefined,
                        at,
                      );
                    },
                  }}
                >
                  {content(ticket)}
                </ReportActions>
              ) : (
                !error && <p className="ticket-result-loading loading">{t("Loading…")}</p>
              )}
            </div>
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
                return resultFocus.view === "report"
                  ? {
                      text,
                      source: {
                        kind: "report",
                        ticketId: ticket.id,
                        workerId: resultFocus.workerId,
                      },
                    }
                  : { text };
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
                source: ticketAnchor(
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
          messageFocus={selection.messageFocus}
          setPanel={open}
          openTicket={() => navigate(root)}
          openSettings={openSettings}
          closePanel={closePanel}
          inactive={inactive}
          quote={quote}
        />
      )}
    </section>
  );
}
