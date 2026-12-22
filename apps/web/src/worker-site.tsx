import {
  type BackgroundTaskId,
  type ProjectId,
  parseConversationView,
  type Ticket,
  type TicketWorker,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ArrowLeft, Ellipsis, Square } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ticketAddress, webLink } from "./address.ts";
import { api, useQuery } from "./api.ts";
import type { TicketPanel } from "./board.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import type { MessageFocus, Quote } from "./quote.ts";
import { failureSummary } from "./run-feedback.ts";
import { Select } from "./select.tsx";
import type { SettingsSection } from "./settings.tsx";
import { useTaskList } from "./task-list.ts";
import { RunProfile } from "./ticket-profile.tsx";
import { reportRecordView } from "./ticket-results-core.ts";
import { TicketStopDialog } from "./ticket-tasks.tsx";
import { CopyButton, ErrorLine } from "./ui.tsx";
import { workerDisplayName, workerOutcome } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

type SessionProps = {
  start?: ReactNode;
  placement: ReactNode;
  projectId: ProjectId;
  ticket: Ticket;
  panel: TicketPanel;
  setPanel: (panel: TicketPanel) => void;
  openTicket: () => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  close: () => void;
  quote: Quote;
  messageFocus?: MessageFocus;
  inactive: boolean;
};

function Execution({
  projectId,
  ticket,
  panel,
  worker,
  messageFocus,
  quote,
  inactive,
  openSettings,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  panel: TicketPanel;
  worker: TicketWorker;
  quote: Quote;
  messageFocus?: MessageFocus;
  inactive: boolean;
  openSettings: SessionProps["openSettings"];
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [task, setTask] = useState<{ taskId: BackgroundTaskId }>();
  const { id: workerId } = worker;
  const { id: ticketId } = ticket;
  const record = panel.kind === "record" ? panel : undefined;
  const owner = useMemo(
    () => ({ kind: "ticket" as const, ticketId, workerId }),
    [ticketId, workerId],
  );
  const connect = useCallback(
    (signal: AbortSignal) => {
      void attempt;
      return api.streamWorker(projectId, ticketId, workerId, { signal });
    },
    [attempt, projectId, ticketId, workerId],
  );
  const live = useConversation(connect, !inactive && !record);
  const taskList = useTaskList({ projectId, owner, enabled: !inactive && !record });
  const entries = useCallback(
    (options: ListEntriesOptions) => api.listWorkerEntries(projectId, ticketId, workerId, options),
    [projectId, ticketId, workerId],
  );
  const readRecord = useCallback(
    async (signal: AbortSignal) =>
      record &&
      reportRecordView(
        record,
        await entries({ maxEntryId: record.entryId, order: "descending", limit: 61, signal }),
      ),
    [record, entries],
  );
  const saved = useQuery(readRecord, attempt, !!record);
  const view = record ? saved.data : live.view;
  const error = record ? saved.error : live.error;
  const failure = useMemo(
    () =>
      worker.failure && view && !parseConversationView(view).live.runFailure
        ? failureSummary(worker.failure, t)
        : undefined,
    [view, worker.failure, t],
  );
  useEffect(() => {
    setTask(panel.kind === "task" ? panel : undefined);
  }, [panel]);
  return (
    <div className="pane worker-execution">
      <ErrorLine message={error || failure} />
      {error && (
        <button
          type="button"
          className="button self-start"
          onClick={() => setAttempt((value) => value + 1)}
        >
          {t("Retry")}
        </button>
      )}
      {!record && (
        <RunTasks
          projectId={projectId}
          owner={owner}
          taskList={taskList}
          focusTask={task}
          enabled={!inactive}
        />
      )}
      {view === null ? (
        <p className="ticket-result-unavailable">
          {t("The original execution record is unavailable.")}
        </p>
      ) : (
        <Transcript
          key={view?.conversation.id}
          projectId={projectId}
          remember={!record}
          ticketId={ticketId}
          messageFocus={messageFocus}
          view={view}
          hidden={inactive}
          quote={quote}
          openSettings={openSettings}
          empty={t("No run messages yet.")}
          readEntries={entries}
          onOpenTask={record ? undefined : (taskId) => setTask({ taskId })}
        />
      )}
    </div>
  );
}

function WorkerMoreMenu({ worker, onStop }: { worker: TicketWorker; onStop: () => void }) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    186,
    180,
    "end",
  );
  useLayoutEffect(() => {
    if (open) popover.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open, popover]);
  const label = t("Stop Worker: {title}", { title: worker.title });
  return (
    <>
      <button
        type="button"
        className="icon"
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("More actions")}
        title={t("More actions")}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover worker-more-menu"
          ref={popover}
          style={position}
          role="menu"
          aria-label={t("More actions")}
        >
          <button
            type="button"
            className="picker-row"
            role="menuitem"
            aria-label={label}
            onClick={() => {
              close(true);
              onStop();
            }}
          >
            <Square />
            {t("Stop Worker")}
          </button>
        </div>
      )}
    </>
  );
}

export function TicketSession(props: SessionProps) {
  const { projectId, ticket, panel, setPanel, inactive, quote, close } = props;
  const { t } = useI18n();
  const [confirmingStop, setConfirmingStop] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  const worker = ticket.workers.find((item) => item.id === panel.workerId);
  const outcome = worker && workerOutcome(ticket, worker);
  const canStop = worker?.status === "running" && ticket.status === "running";
  useEffect(() => {
    if (inactive || !canStop) return;
    function shortcut(event: KeyboardEvent) {
      if (!isStopShortcut(event) || document.querySelector("dialog[open]")) return;
      if (!(event.target instanceof Element && event.target.closest(".worker-site"))) return;
      event.preventDefault();
      setConfirmingStop(true);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [inactive, canStop]);
  const record = panel.kind === "record";
  return (
    <section
      className="worker-site pane"
      aria-label={worker ? workerDisplayName(worker) : t("Unavailable Worker")}
    >
      <header className="worker-site-header">
        <span className="worker-site-single">
          {props.start}
          <button
            ref={back}
            className="icon"
            type="button"
            title={t("Back")}
            aria-label={t("Back")}
            onClick={close}
          >
            <ArrowLeft />
          </button>
        </span>
        {!record && ticket.workers.length > 1 ? (
          <Select
            className="worker-target-picker"
            ariaLabel={t("Worker")}
            value={panel.workerId}
            placeholder={t("Unavailable Worker")}
            minWidth={300}
            onChange={(workerId) => setPanel({ kind: "run", workerId })}
            options={ticket.workers.map((item) => ({
              value: item.id,
              label: workerDisplayName(item),
              hint: t(workerOutcome(ticket, item).label),
            }))}
          />
        ) : (
          <h3 className="truncate">
            {record
              ? t("Execution record")
              : worker
                ? workerDisplayName(worker)
                : t("Unavailable Worker")}
          </h3>
        )}
        {worker && (
          <CopyButton
            label="Copy link"
            successToast="Link copied"
            getText={() =>
              webLink(
                ticketAddress(projectId, {
                  id: ticket.id,
                  panel: { kind: "run", workerId: worker.id },
                }),
              )
            }
          />
        )}
        {worker && canStop && (
          <WorkerMoreMenu worker={worker} onStop={() => setConfirmingStop(true)} />
        )}
        <span className="worker-site-single">{props.placement}</span>
      </header>
      {worker && confirmingStop && (
        <TicketStopDialog
          projectId={projectId}
          ticket={ticket}
          worker={worker}
          onClose={() => setConfirmingStop(false)}
        />
      )}
      <div className="worker-site-meta">
        {worker && record && <span>{workerDisplayName(worker)}</span>}
        {outcome && !record && (
          <>
            <span className="ticket-status" data-status={outcome.status}>
              {t(outcome.label)}
            </span>
            <RunProfile worker={worker} />
          </>
        )}
        <button
          type="button"
          className="ticket-origin worker-site-single"
          title={ticket.title}
          onClick={props.openTicket}
        >
          {ticket.title}
        </button>
        {!record && worker?.status === "running" && worker.progress && (
          <p title={worker.progress}>{worker.progress}</p>
        )}
      </div>
      {worker ? (
        <PanelBoundary resetKeys={[worker.id, record]}>
          <Execution
            key={`${projectId}:${worker.id}:${panel.kind === "record" ? panel.entryId : "live"}`}
            projectId={projectId}
            ticket={ticket}
            panel={panel}
            worker={worker}
            messageFocus={props.messageFocus}
            quote={quote}
            inactive={inactive}
            openSettings={props.openSettings}
          />
        </PanelBoundary>
      ) : (
        <ErrorLine message={t("Selected Worker is unavailable.")} />
      )}
    </section>
  );
}
