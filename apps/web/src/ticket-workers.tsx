import {
  type BackgroundTaskId,
  liveStateOf,
  type ProjectId,
  type Ticket,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import {
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  LoaderCircle,
  type LucideIcon,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { ticketAddress, webLink } from "./address.ts";
import { api } from "./api.ts";
import {
  type BoardSelection,
  WORKER_ACTIVITY_LABELS,
  type WorkerActivityState,
  workerActivityState,
} from "./board.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { failureSummary } from "./run-feedback.ts";
import { Select } from "./select.tsx";
import type { SettingsSection } from "./settings.tsx";
import { useTaskList } from "./task-list.ts";
import { RunProfile } from "./ticket-profile.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";
import { WorkerCloseDialog } from "./worker-close-dialog.tsx";
import { canCloseWorker, workerDisplayName, workerFailureSettings } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

const workIcons = {
  queued: CircleDashed,
  running: LoaderCircle,
  idle: CircleDashed,
  replied: CircleCheck,
  failed: CircleAlert,
  closed: CircleCheck,
} satisfies Record<WorkerActivityState, LucideIcon>;

export function TicketWorkers({
  workers,
  openWorker,
}: {
  workers: readonly TicketWorker[];
  openWorker: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  if (!workers.length) return null;
  return (
    <ul className="ticket-workers">
      {workers.map((worker) => {
        const status = workerActivityState(worker);
        const Icon = workIcons[status];
        const note = worker.failure
          ? failureSummary(worker.failure, t)
          : status === "running" || status === "queued"
            ? undefined
            : worker.reply?.summary;
        return (
          <li key={worker.id} data-status={status}>
            <button type="button" className="ticket-work-row" onClick={() => openWorker(worker.id)}>
              <span className="ticket-toggle ticket-work-icon" data-status={status}>
                <Icon className="ticket-state" aria-hidden="true" />
              </span>
              <span className="ticket-worker-name">{worker.title}</span>
              <span className="ticket-status" data-status={status}>
                {t(WORKER_ACTIVITY_LABELS[status])}
              </span>
              <ChevronRight aria-hidden="true" />
              {note && (
                <span className="ticket-worker-note" title={note}>
                  {note}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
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

const WorkerToolDetail = lazyPart(async () => ({
  default: (await import("./history-tool-detail.tsx")).HistoryToolDetail,
}));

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
  const [record, setRecord] = useState<{ entryId: number; callId: string }>();
  const openRecord = useCallback((entryId: number, callId: string) => {
    setRecord({ entryId, callId });
  }, []);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [focusedTask, setFocusedTask] = useState<{ taskId: BackgroundTaskId } | undefined>(
    selection.taskId ? { taskId: selection.taskId } : undefined,
  );
  const openTask = useCallback((taskId: BackgroundTaskId) => {
    setTasksOpen(true);
    setFocusedTask({ taskId });
  }, []);
  useEffect(() => {
    if (selection.taskId) openTask(selection.taskId);
    else setFocusedTask(undefined);
  }, [selection.taskId, openTask]);
  const { id: workerId } = worker;
  const owner = useMemo(
    () => ({ kind: "worker" as const, ticketId: ticket.id, workerId }),
    [ticket.id, workerId],
  );
  const taskList = useTaskList({ projectId, owner, enabled: !inactive });
  const [attempt, setAttempt] = useState(0);
  const connect = useCallback(
    (signal: AbortSignal, from?: number) => {
      void attempt;
      return api.streamAgent(projectId, owner, { signal, from });
    },
    [attempt, projectId, owner],
  );
  const live = useConversation(connect, !inactive);
  const entries = useCallback(
    (options: ListEntriesOptions) => api.listAgentEntries(projectId, owner, options),
    [projectId, owner],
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
  const settings = workerFailureSettings([worker]);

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
          onChange={(next) => navigate({ id: ticket.id, workerId: next }, false)}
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
          text={webLink(ticketAddress(projectId, { id: ticket.id, workerId }))}
        />
        {canCloseWorker(worker) && (
          <ActionMenu
            label={t("Actions for {name}", { name: worker.title })}
            groups={[[{ label: "Close Worker", icon: <CircleX />, run: () => setClosing(true) }]]}
          />
        )}
      </div>
      {worker.failure && settings.length > 0 && (
        <div className="worker-detail-failure-actions">
          {settings.map(({ section, provider }) => (
            <button
              type="button"
              className="button"
              key={`${section}:${provider}`}
              onClick={() => openSettings(section, provider)}
            >
              {t(section === "providers" ? "Open provider settings" : "Open model settings")}
            </button>
          ))}
        </div>
      )}
      {(taskList.tasks.length > 0 || taskList.error) && (
        <details
          className="worker-tasks-details"
          open={tasksOpen}
          onToggle={(event) => setTasksOpen(event.currentTarget.open)}
        >
          <summary>
            {t("Background tasks")}{" "}
            <span className="tabular-nums text-subtle">{taskList.tasks.length}</span>
          </summary>
          <RunTasks
            projectId={projectId}
            owner={owner}
            taskList={taskList}
            focusTask={focusedTask}
            enabled={!inactive && tasksOpen}
          />
        </details>
      )}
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
            mode="log"
            ticketId={ticket.id}
            messageFocus={focus}
            view={live.view}
            hidden={inactive}
            quote={quote}
            openSettings={openSettings}
            empty={t("No run messages yet.")}
            readEntries={entries}
            onOpenTask={openTask}
            openRecord={openRecord}
            taskOwner={owner}
          />
        </PanelBoundary>
      </div>
      {record && !inactive && (
        <Dialog
          title={workerDisplayName(worker)}
          onClose={() => setRecord(undefined)}
          className="worker-call"
        >
          <PanelBoundary resetKeys={[record]}>
            <Suspense fallback={<Loading />}>
              <WorkerToolDetail projectId={projectId} owner={owner} {...record} />
            </Suspense>
          </PanelBoundary>
        </Dialog>
      )}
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
