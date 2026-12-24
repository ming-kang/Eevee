import type { BackgroundTaskRecord, ProjectId, Ticket, TicketId } from "@eevee/protocol";
import { SquareTerminal } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useProjectSignal } from "./project-events.tsx";
import { type TimelineTarget, ticketStale } from "./project-events-core.ts";
import { useTaskList } from "./task-list.ts";
import { groupTicketTasks, type TicketTaskGroup, ticketTaskOwner } from "./ticket-tasks-core.ts";
import { ErrorLine } from "./ui.tsx";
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
    if (ticketStale(signal, ticketId)) reload();
  });
  return { refresh, reload };
}

function OwnedRunTasks({
  projectId,
  ticketId,
  group,
  alone,
  open,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  group: TicketTaskGroup;
  alone: boolean;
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
        hideLabel={alone}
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
      aria-label={t("Background tasks")}
      aria-busy={loading || undefined}
    >
      <h3 className="ticket-tasks-heading">
        <SquareTerminal />
        <span>{t("Background tasks")}</span>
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
            alone={groups.length === 1}
            open={open}
          />
        ))
      )}
    </section>
  );
}
