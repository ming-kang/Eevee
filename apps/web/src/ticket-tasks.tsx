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
import { Dialog, ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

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
  if (!loading && !error && !groups?.length) return null;
  return (
    <section
      className="ticket-tasks"
      aria-label={t("Tasks and services")}
      aria-busy={loading || undefined}
    >
      <h3 className="ticket-tasks-heading">
        <SquareTerminal />
        <span>{t("Tasks and services")}</span>
      </h3>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button ticket-tasks-retry" onClick={reload}>
          {t("Retry")}
        </button>
      )}
      {loading ? (
        <p className="ticket-tasks-status" role="status">
          {t("Loading…")}
        </p>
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
  const workers = target ? [] : affectedStopWorkers(impact.ticket);
  const tasks = stopScopeTasks(impact.tasks, impact.ticket.id, target);
  const owners = new Map(
    impact.ticket.workers.map((worker) => [worker.id, workerDisplayName(worker)]),
  );
  return (
    <div className="ticket-stop-impact">
      {workers.length > 0 && (
        <section aria-label={t("Active Workers")}>
          <h3>{t("Active Workers")}</h3>
          <ul className="ticket-stop-workers">
            {workers.map((worker) => (
              <li key={worker.id}>{workerDisplayName(worker)}</li>
            ))}
          </ul>
        </section>
      )}
      {tasks.length > 0 && (
        <section aria-label={t("Running tasks and services")}>
          <h3>{t("Running tasks and services")}</h3>
          <ul className="ticket-stop-task-list scroll">
            {tasks.map((task) => (
              <li key={ticketTaskKey(task)}>
                <div className="ticket-stop-task-command">
                  <code>{task.command}</code>
                  {task.detached && <span className="worker-task-service">{t("Service")}</span>}
                </div>
                {!target && (
                  <div className="ticket-stop-task-meta">
                    {owners.get(task.workerId) ?? task.workerId}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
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
      {impact && <StopImpactDetails impact={impact} target={target} />}
      {changed && (
        <p className="ticket-stop-changed" role="status">
          {t("This list changed, so confirm again.")}
        </p>
      )}
      {loading && (
        <p className="ticket-stop-status" role="status">
          {t("Loading…")}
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
