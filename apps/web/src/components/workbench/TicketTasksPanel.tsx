import type { BackgroundTaskRecord, ProjectId, TicketId } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { taskStatusPhase } from "../../lib/format.ts";
import { TaskMasterDetail, type TaskMasterDetailItem } from "./TaskMasterDetail.tsx";

export function TicketTasksPanel({
  projectId,
  ticketId,
  stateTasks,
}: {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly stateTasks: readonly BackgroundTaskRecord[];
}) {
  const [fetchedTasks, setFetchedTasks] = useState<readonly BackgroundTaskRecord[]>([]);
  const [overrides, setOverrides] = useState<Record<string, BackgroundTaskRecord>>({});
  const [loading, setLoading] = useState(false);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listTicketTasks(projectId, ticketId);
      setFetchedTasks(res.tasks);
    } catch {
      // State stream tasks remain visible even if list fails
    } finally {
      setLoading(false);
    }
  }, [projectId, ticketId]);

  useEffect(() => {
    setFetchedTasks([]);
    setOverrides({});
    void loadTasks();
  }, [loadTasks]);

  const handleTaskUpdate = useCallback((_tid: TicketId, updated: BackgroundTaskRecord) => {
    setOverrides((prev) => ({ ...prev, [updated.id]: updated }));
  }, []);

  const mergedTasks = useMemo<readonly TaskMasterDetailItem[]>(() => {
    const byId = new Map<string, BackgroundTaskRecord>();
    for (const task of fetchedTasks) byId.set(task.id, task);
    for (const task of stateTasks) byId.set(task.id, task);
    for (const task of Object.values(overrides)) byId.set(task.id, task);
    return [...byId.values()]
      .sort(
        (a, b) =>
          taskStatusPhase(a.status) - taskStatusPhase(b.status) || b.startedAt - a.startedAt,
      )
      .map((task) => ({ ...task, ticketId }));
  }, [fetchedTasks, stateTasks, overrides, ticketId]);

  return (
    <TaskMasterDetail
      key={`${projectId}:${ticketId}`}
      projectId={projectId}
      tasks={mergedTasks}
      loading={loading}
      onTaskUpdate={handleTaskUpdate}
    />
  );
}
