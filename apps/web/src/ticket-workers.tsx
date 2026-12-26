import {
  type BackgroundTaskId,
  liveStateOf,
  type ProjectId,
  type Ticket,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ticketAddress, webLink } from "./address.ts";
import { api } from "./api.ts";
import { type BoardSelection, WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { Select } from "./select.tsx";
import type { SettingsSection } from "./settings.tsx";
import { useTaskList } from "./task-list.ts";
import { RunProfile } from "./ticket-profile.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { WorkerCloseDialog } from "./worker-close-dialog.tsx";
import { canCloseWorker, workerDisplayName, workerFailureSettings } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

export function TicketWorkers({
  projectId,
  ticket,
  openWorker,
  openSettings,
  onClosed,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  openWorker: (workerId: WorkerId) => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  onClosed?: () => void;
}) {
  const { t } = useI18n();
  const [closing, setClosing] = useState<TicketWorker>();
  const workers = [...ticket.workers].sort(
    (left, right) => Number(left.closedAt !== undefined) - Number(right.closedAt !== undefined),
  );
  if (!workers.length) return <Empty>{t("No Workers yet.")}</Empty>;
  return (
    <>
      <ul className="ticket-workers">
        {workers.map((worker) => {
          const state = workerActivityState(worker);
          const note = worker.failure ? failureSummary(worker.failure, t) : worker.reply?.summary;
          const failureTargets =
            state !== "closed" && worker.failure ? workerFailureSettings([worker]) : [];
          const statusKey = state !== "closed" && worker.failure ? "failed" : state;
          return (
            <li key={worker.id} data-status={statusKey}>
              <button type="button" onClick={() => openWorker(worker.id)}>
                <span className="ticket-worker-name">{workerDisplayName(worker)}</span>
                <span className="ticket-status" data-status={statusKey}>
                  {statusKey === "failed" ? t("Failed") : t(WORKER_ACTIVITY_LABELS[state])}
                </span>
                <ChevronRight />
                {state === "running" && (
                  <span className="ticket-worker-note">
                    {t("Started")} <RelativeTime at={worker.startedAt} />
                  </span>
                )}
                {note && <span className="ticket-worker-note">{note}</span>}
              </button>
              {(worker.closedAt === undefined || failureTargets.length > 0) && (
                <div className="ticket-worker-actions">
                  {failureTargets.map(({ section, provider }) => (
                    <button
                      type="button"
                      className="button"
                      key={`${section}:${provider}`}
                      onClick={() => openSettings(section, provider)}
                    >
                      {t(
                        section === "providers" ? "Open provider settings" : "Open model settings",
                      )}
                    </button>
                  ))}
                  {worker.closedAt === undefined && (
                    <button type="button" className="button" onClick={() => setClosing(worker)}>
                      {t("Close")}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {closing && (
        <WorkerCloseDialog
          projectId={projectId}
          ticketId={ticket.id}
          worker={closing}
          onClose={() => setClosing(undefined)}
          onClosed={onClosed}
        />
      )}
    </>
  );
}

export function WorkerDetail(props: {
  projectId: ProjectId;
  ticket: Ticket;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  quote: Quote;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  onClosed: () => void;
}) {
  const { ticket, selection, leaveWorker } = props;
  const { t } = useI18n();
  const worker = ticket.workers.find((item) => item.id === selection.workerId);
  if (!worker)
    return (
      <div className="worker-detail-unavailable">
        <Empty>{t("Unavailable Worker")}</Empty>
        <button type="button" className="button" onClick={leaveWorker}>
          {t("Back")}
        </button>
      </div>
    );
  return <WorkerSession key={worker.id} {...props} worker={worker} />;
}

function WorkerSession({
  projectId,
  ticket,
  worker,
  selection,
  navigate,
  leaveWorker,
  quote,
  openSettings,
  inactive,
  onClosed,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  worker: TicketWorker;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  quote: Quote;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  onClosed: () => void;
}) {
  const { t } = useI18n();
  const [closing, setClosing] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [focusedTask, setFocusedTask] = useState<{ taskId: BackgroundTaskId } | undefined>(
    selection.taskId ? { taskId: selection.taskId } : undefined,
  );
  const openTask = useCallback((taskId: BackgroundTaskId) => {
    setTasksOpen(true);
    setFocusedTask({ taskId });
  }, []);
  useEffect(() => {
    setFocusedTask(selection.taskId ? { taskId: selection.taskId } : undefined);
  }, [selection.taskId]);
  const { id: workerId } = worker;
  const owner = useMemo(
    () => ({ kind: "ticket" as const, ticketId: ticket.id, workerId }),
    [ticket.id, workerId],
  );
  const taskList = useTaskList({ projectId, owner, enabled: !inactive });
  const [attempt, setAttempt] = useState(0);
  const connect = useCallback(
    (signal: AbortSignal, from?: number) => {
      void attempt;
      return api.streamWorker(projectId, ticket.id, workerId, { signal, from });
    },
    [attempt, projectId, ticket.id, workerId],
  );
  const live = useConversation(connect, !inactive);
  const entries = useCallback(
    (options: ListEntriesOptions) => api.listWorkerEntries(projectId, ticket.id, workerId, options),
    [projectId, ticket.id, workerId],
  );
  const failure = useMemo(
    () =>
      worker.failure && live.view && !liveStateOf(live.view)?.runFailure
        ? failureSummary(worker.failure, t)
        : undefined,
    [live.view, worker.failure, t],
  );
  const focus: MessageFocus | undefined =
    selection.entryId === undefined
      ? undefined
      : {
          kind: "message",
          conversationId: WorkerId.number(workerId),
          key: `${selection.entryId}:0`,
        };
  const state = workerActivityState(worker);

  return (
    <div className="worker-detail">
      <div className="worker-detail-toolbar">
        <button
          type="button"
          className="icon"
          aria-label={t("Back")}
          title={t("Back")}
          onClick={leaveWorker}
        >
          <ArrowLeft />
        </button>
        <Select
          className="worker-target-picker"
          ariaLabel={t("Worker")}
          value={workerId}
          minWidth={200}
          onChange={(next) => navigate({ id: ticket.id, tab: "workers", workerId: next }, false)}
          options={ticket.workers.map((item) => ({
            value: item.id,
            label: workerDisplayName(item),
            hint: t(WORKER_ACTIVITY_LABELS[workerActivityState(item)]),
          }))}
        />
        <span className="ticket-status" data-status={state}>
          {t(WORKER_ACTIVITY_LABELS[state])}
        </span>
        <RunProfile worker={worker} />
        <CopyButton
          label="Copy link"
          text={webLink(ticketAddress(projectId, { id: ticket.id, tab: "workers", workerId }))}
        />
        {canCloseWorker(worker) && (
          <button type="button" className="button" onClick={() => setClosing(true)}>
            {t("Close Worker")}
          </button>
        )}
      </div>
      {(worker.failure || worker.reply?.summary) && (
        <p className="worker-detail-note" data-failure={worker.failure || undefined}>
          {worker.failure ? failureSummary(worker.failure, t) : worker.reply?.summary}
        </p>
      )}
      <details
        className="worker-tasks-details"
        open={tasksOpen}
        onToggle={(event) => setTasksOpen(event.currentTarget.open)}
      >
        <summary>{t("Background tasks")}</summary>
        <RunTasks
          projectId={projectId}
          owner={owner}
          taskList={taskList}
          focusTask={focusedTask}
          enabled={!inactive}
          hideLabel
          onOpenTask={(task) => setFocusedTask({ taskId: task.id })}
        />
      </details>
      <div className="worker-detail-transcript">
        <ErrorLine message={live.error || failure} />
        {live.error && (
          <button
            type="button"
            className="button self-start"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("Retry")}
          </button>
        )}
        <PanelBoundary resetKeys={[workerId]}>
          <Transcript
            key={workerId}
            projectId={projectId}
            remember
            ticketId={ticket.id}
            messageFocus={focus}
            view={live.view}
            hidden={inactive}
            quote={quote}
            openSettings={openSettings}
            empty={t("No run messages yet.")}
            readEntries={entries}
            onOpenTask={openTask}
            taskOwner={owner}
          />
        </PanelBoundary>
      </div>
      {closing && (
        <WorkerCloseDialog
          projectId={projectId}
          ticketId={ticket.id}
          worker={worker}
          onClose={() => setClosing(false)}
          onClosed={onClosed}
        />
      )}
    </div>
  );
}
