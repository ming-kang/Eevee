import type {
  BackgroundTaskRecord,
  ProjectId,
  Ticket,
  TicketId,
  TicketWorker,
} from "@eevee/protocol";
import { SquareTerminal } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TICKET_STATUS_LABELS } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import { useProjectSignal } from "./project-events.tsx";
import { type TimelineTarget, ticketTasksStale } from "./project-events-core.ts";
import { useTaskList } from "./task-list.ts";
import {
  affectedStopWorkers,
  groupTicketTasks,
  stopImpactChanged,
  stopScopeTasks,
  type TicketStopImpact,
  type TicketTaskGroup,
  type TicketWorkerStopTarget,
  ticketStopRequestFor,
  ticketTaskKey,
  ticketTaskOwner,
} from "./ticket-tasks-core.ts";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";
import { TASK_STATUS_LABELS } from "./worker-tasks-core.ts";

async function requestActiveTicketTasks(
  projectId: ProjectId,
  ticketId: TicketId,
  signal?: AbortSignal,
) {
  const result = await api.listProjectTasks(projectId, { ticketId, status: "active", signal });
  return result.tasks;
}

function useTaskRefresh(ticketId: TicketId) {
  const [refresh, setRefresh] = useState(0);
  const reload = () => setRefresh((value) => value + 1);
  useProjectSignal((signal) => {
    if (ticketTasksStale(signal, ticketId)) reload();
  });
  return { refresh, reload };
}

function useTicketStopImpact(projectId: ProjectId, ticket: Ticket) {
  const ticketId = ticket.id;
  const { refresh, reload } = useTaskRefresh(ticketId);
  const load = useCallback(
    async (signal?: AbortSignal): Promise<TicketStopImpact> => {
      const [detail, tasks] = await Promise.all([
        api.getTicket(projectId, ticketId, signal),
        requestActiveTicketTasks(projectId, ticketId, signal),
      ]);
      return { ticket: detail.ticket, tasks };
    },
    [projectId, ticketId],
  );
  const { data: impact, error } = useQuery(load, refresh + ticket.revision);
  return { impact, error, load, reload };
}

function OwnedRunTasks({
  projectId,
  ticketId,
  group,
  open,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  group: TicketTaskGroup;
  open: (target: TimelineTarget) => void;
}) {
  const workerId = group.workerId;
  const owner = useMemo(() => ticketTaskOwner(ticketId, { workerId }), [ticketId, workerId]);
  const taskList = useTaskList({ projectId, owner, providedTasks: group.tasks });
  const openTask = useCallback(
    (task: BackgroundTaskRecord) => open({ kind: "task", taskId: task.id, workerId }),
    [open, workerId],
  );
  return (
    <div className="ticket-task-group">
      <RunTasks
        projectId={projectId}
        owner={owner}
        taskList={taskList}
        label={group.worker ? workerDisplayName(group.worker) : group.workerId}
        onOpenTask={openTask}
        liveOutput={false}
      />
    </div>
  );
}

export function TicketTasks({
  projectId,
  ticket,
  open,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  open: (target: TimelineTarget) => void;
}) {
  const { t } = useI18n();
  const ticketId = ticket.id;
  const { refresh, reload } = useTaskRefresh(ticketId);
  const load = useCallback(
    (signal: AbortSignal) => requestActiveTicketTasks(projectId, ticketId, signal),
    [projectId, ticketId],
  );
  const { data: tasks, error } = useQuery(load, refresh);
  const groups = useMemo(() => tasks && groupTicketTasks(tasks, ticket), [tasks, ticket]);
  const loading = !tasks && !error;
  return (
    <section
      className="ticket-tasks"
      aria-label={t("Tasks and services")}
      aria-busy={loading || undefined}
    >
      <h3 className="ticket-tasks-heading">
        <SquareTerminal />
        <span>{t("Tasks and services")}</span>
        {tasks && <span className="ticket-tasks-count tabular-nums">{tasks.length}</span>}
      </h3>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button ticket-tasks-retry" onClick={reload}>
          {t("Retry")}
        </button>
      )}
      {loading ? (
        <p className="ticket-tasks-status" role="status">
          {t("Loading tasks and services…")}
        </p>
      ) : groups?.length === 0 && !error ? (
        <Empty>{t("No active tasks or services.")}</Empty>
      ) : (
        groups?.map((group) => (
          <OwnedRunTasks
            key={`${projectId}:${group.workerId}`}
            projectId={projectId}
            ticketId={ticket.id}
            group={group}
            open={open}
          />
        ))
      )}
    </section>
  );
}

function StopImpactDetails({
  impact,
  target,
}: {
  impact: TicketStopImpact;
  target?: TicketWorkerStopTarget;
}) {
  const { t } = useI18n();
  const workers = affectedStopWorkers(impact.ticket, target);
  const tasks = stopScopeTasks(impact.tasks, impact.ticket.id, target);
  const owners = new Map(
    impact.ticket.workers.map((worker) => [worker.id, workerDisplayName(worker)]),
  );
  return (
    <div className="ticket-stop-impact">
      <section aria-label={t("Active Workers")}>
        <h3>{t("Active Workers")}</h3>
        {workers.length ? (
          <ul className="ticket-stop-workers">
            {workers.map((worker) => (
              <li key={worker.id}>
                <span>{workerDisplayName(worker)}</span>
                <span className="status" data-status={worker.status}>
                  {t(TICKET_STATUS_LABELS[worker.status])}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("No active Workers.")}</p>
        )}
      </section>
      <section aria-label={t("Running tasks and services")}>
        <h3>{t("Running tasks and services")}</h3>
        {tasks.length ? (
          <ul className="ticket-stop-task-list scroll">
            {tasks.map((task) => (
              <li key={ticketTaskKey(task)}>
                <div className="ticket-stop-task-command">
                  <code>{task.command}</code>
                  {task.detached && <span className="worker-task-service">{t("Service")}</span>}
                </div>
                <div className="ticket-stop-task-meta">
                  <span>{owners.get(task.workerId) ?? task.workerId}</span>
                  <span className="status" data-status={task.status}>
                    {t(TASK_STATUS_LABELS[task.status])}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("No active tasks or services.")}</p>
        )}
      </section>
    </div>
  );
}

export function TicketStopDialog({
  projectId,
  ticket,
  worker,
  onClose,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  worker?: TicketWorker;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [changed, setChanged] = useState(false);
  const target = worker ? { id: worker.id } : undefined;
  const { impact, error, load, reload } = useTicketStopImpact(projectId, ticket);
  const loading = !impact && !error;
  const request = impact ? ticketStopRequestFor(impact.ticket, target) : undefined;
  const close = () => {
    if (!action.busy) onClose();
  };

  function confirm() {
    if (!impact || !request || loading || error || action.busy) return;
    setChanged(false);
    void action.run(async () => {
      const latest = await load();
      const latestRequest = ticketStopRequestFor(latest.ticket, target);
      if (stopImpactChanged(impact, latest, target) || !latestRequest) {
        reload();
        setChanged(true);
        return;
      }
      try {
        await api.stopTicket(projectId, ticket.id, latestRequest);
        onClose();
      } catch (cause) {
        reload();
        throw cause;
      }
    });
  }

  return (
    <Dialog
      title={worker ? t("Stop Worker: {title}", { title: worker.title }) : t("Stop ticket")}
      onClose={close}
      className="ticket-stop-dialog"
    >
      <p className="ticket-stop-scope">
        {t(
          worker
            ? "Stop only this Worker's current run and its active tasks and services?"
            : "Stop all Workers and background services for this ticket?",
        )}
      </p>
      <p className="ticket-stop-note">
        {t(
          worker
            ? "Other Workers and their tasks and services will not be affected."
            : "All active Workers are affected. Router and other tickets are not affected.",
        )}
      </p>
      {impact && <StopImpactDetails impact={impact} target={target} />}
      {changed && (
        <p className="ticket-stop-changed" role="status">
          {t("The work changed. Review the updated list, then confirm again.")}
        </p>
      )}
      {loading && (
        <p className="ticket-stop-status" role="status">
          {t("Loading tasks and services…")}
        </p>
      )}
      {!loading && impact && !request && !error && (
        <p className="ticket-stop-status">
          {t("There is no active work left to stop in this scope.")}
        </p>
      )}
      <ErrorLine message={error || action.error} />
      <div className="dialog-actions">
        <button
          type="button"
          className="button"
          data-autofocus
          disabled={action.busy}
          onClick={close}
        >
          {t(request ? "Cancel" : "Close")}
        </button>
        {error && (
          <button type="button" className="button" disabled={action.busy} onClick={reload}>
            {t("Retry")}
          </button>
        )}
        {impact && request && !error && (
          <button
            type="button"
            className="button danger"
            aria-busy={action.busy || undefined}
            disabled={action.busy || loading || Boolean(error)}
            onClick={confirm}
          >
            {action.busy
              ? t("Stopping…")
              : action.error
                ? t("Retry")
                : worker
                  ? t("Stop Worker")
                  : t("Stop ticket")}
          </button>
        )}
      </div>
    </Dialog>
  );
}
