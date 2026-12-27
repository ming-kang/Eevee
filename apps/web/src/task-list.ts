import type { AgentRef, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useProjectState } from "./project-events.tsx";
import { projectQueryRevision } from "./project-events-core.ts";
import { replaceTaskList, updateTaskList } from "./worker-tasks-core.ts";

const TASK_LIST_LIMIT = 100;

export function useTaskList({
  projectId,
  owner,
  enabled = true,
  providedTasks,
}: {
  projectId: ProjectId;
  owner: AgentRef;
  enabled?: boolean;
  providedTasks?: readonly BackgroundTaskRecord[];
}) {
  const [tasks, setTasks] = useState<readonly BackgroundTaskRecord[]>(providedTasks ?? []);
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.listTasks(projectId, owner, { signal, limit: TASK_LIST_LIMIT }),
    [projectId, owner],
  );
  const scope = owner.kind === "router" ? "router" : owner.ticketId;
  const revision = projectQueryRevision(useProjectState(), scope, refresh);
  const { data, error } = useQuery(load, revision, enabled && providedTasks === undefined);
  useEffect(() => {
    if (providedTasks) setTasks((current) => replaceTaskList(current, providedTasks));
    else if (data) setTasks((current) => replaceTaskList(current, data.tasks));
  }, [data, providedTasks]);
  const update = useCallback((task: BackgroundTaskRecord) => {
    setTasks((current) => updateTaskList(current, task));
  }, []);
  const reload = useCallback(() => {
    if (providedTasks === undefined) setRefresh((value) => value + 1);
  }, [providedTasks]);
  const loaded = providedTasks !== undefined || data !== undefined || tasks.length > 0;
  return useMemo(
    () => ({ tasks, error, update, reload, loaded }),
    [tasks, error, update, reload, loaded],
  );
}

export type TaskList = ReturnType<typeof useTaskList>;
