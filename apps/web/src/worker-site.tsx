import {
  type BackgroundTaskId,
  type ProjectId,
  parseConversationView,
  type Ticket,
  type TicketWorker,
  ticketTitle,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import { type TicketPanel, WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { failureSummary } from "./run-feedback.ts";
import { Select } from "./select.tsx";
import type { SettingsSection } from "./settings.tsx";
import { useTaskList } from "./task-list.ts";
import { RunProfile } from "./ticket-profile.tsx";
import { replyRecordView } from "./ticket-results-core.ts";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import {
  type CloseDialogState,
  closeDialogAfterResult,
  startCloseConfirmation,
} from "./worker-close-core.ts";
import { canCloseWorker, workerDisplayName } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

type SessionProps = {
  projectId: ProjectId;
  ticket: Ticket;
  panel: TicketPanel;
  setPanel: (panel: TicketPanel) => void;
  openTicket: () => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  closePanel: () => void;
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
      replyRecordView(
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

export function TicketSession(props: SessionProps) {
  const { projectId, ticket, panel, setPanel, inactive, quote, closePanel } = props;
  const { t } = useI18n();
  const [closeDialog, setCloseDialog] = useState<CloseDialogState>({ step: "idle" });
  const closeAction = useAction();
  const site = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (inactive) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest(".board-detail")
    )
      return;
    back.current?.focus({ preventScroll: true });
  }, [inactive]);
  const worker = ticket.workers.find((item) => item.id === panel.workerId);
  const closable = worker ? canCloseWorker(worker) : false;
  useEffect(() => {
    if (inactive || !closable) return;
    function shortcut(event: KeyboardEvent) {
      const root = site.current;
      if (
        !isStopShortcut(event) ||
        document.querySelector("dialog[open]") ||
        !root ||
        root.closest("[inert], [hidden]") ||
        !(event.target instanceof Element) ||
        !root.contains(event.target)
      )
        return;
      event.preventDefault();
      setCloseDialog(startCloseConfirmation());
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [inactive, closable]);
  const record = panel.kind === "record";
  const title = ticketTitle(ticket.content) || t("Untitled");
  return (
    <section
      ref={site}
      className="worker-site pane"
      aria-label={worker ? workerDisplayName(worker) : t("Unavailable Worker")}
    >
      <header className="worker-site-header">
        <button
          ref={back}
          className="icon worker-site-back"
          type="button"
          title={t("Back")}
          aria-label={t("Back")}
          onClick={closePanel}
        >
          <ArrowLeft />
        </button>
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
              hint: t(WORKER_ACTIVITY_LABELS[workerActivityState(item)]),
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
            text={webLink(
              ticketAddress(projectId, {
                id: ticket.id,
                panel: { kind: "run", workerId: worker.id },
              }),
            )}
          />
        )}
        {worker && closable && (
          <button
            type="button"
            className="button"
            aria-label={t("Close Worker")}
            title={t("Close Worker")}
            onClick={() => setCloseDialog(startCloseConfirmation())}
          >
            {t("Close")}
          </button>
        )}
      </header>
      <ErrorLine message={closeAction.error} />
      {worker && closeDialog.step === "confirm_close" && (
        <ConfirmDialog
          title={t("Close {name}?", { name: workerDisplayName(worker) })}
          message={t("A closed Worker can’t be reopened.")}
          confirm={t("Close")}
          onClose={() => setCloseDialog({ step: "idle" })}
          onConfirm={() => {
            const closeId = worker.id;
            void closeAction.run(async () => {
              const result = await api.closeWorker(projectId, ticket.id, closeId);
              setCloseDialog(closeDialogAfterResult(result));
            });
          }}
        />
      )}
      {worker && closeDialog.step === "confirm_stop_tasks" && (
        <ConfirmDialog
          title={t("Close {name}?", { name: workerDisplayName(worker) })}
          message={
            <>
              {t("Active background tasks prevent closing this Worker:")}
              <br />
              {closeDialog.tasks.map((task, index) => (
                <span key={task.id}>
                  {index > 0 && <br />}
                  <code>{task.id}</code> {task.status} — {task.command}
                </span>
              ))}
              <br />
              {t("A closed Worker can’t be reopened.")}
            </>
          }
          confirm={t("Stop tasks and close")}
          cancel={t("Keep Worker")}
          onClose={() => setCloseDialog({ step: "idle" })}
          onConfirm={() => {
            const closeId = worker.id;
            setCloseDialog({ step: "idle" });
            void closeAction.run(async () => {
              await api.closeWorker(projectId, ticket.id, closeId, { stopTasks: true });
            });
          }}
        />
      )}
      <div className="worker-site-meta">
        {worker && record && <span>{workerDisplayName(worker)}</span>}
        {worker && !record && (
          <>
            <span className="ticket-status" data-status={workerActivityState(worker)}>
              {t(WORKER_ACTIVITY_LABELS[workerActivityState(worker)])}
            </span>
            <RunProfile worker={worker} />
          </>
        )}
        <button
          type="button"
          className="ticket-origin worker-site-single"
          title={title}
          onClick={props.openTicket}
        >
          {title}
        </button>
        {!record && worker?.reply?.summary && (
          <p title={worker.reply.summary}>{worker.reply.summary}</p>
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
