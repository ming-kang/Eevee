import type { BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { TaskOwner } from "@eevee/protocol/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useProjectState } from "./project-events.tsx";
import { replaceTaskList, updateTaskList } from "./worker-tasks-core.ts";

export function useTaskList({
  projectId,
  owner,
  enabled = true,
  providedTasks,
}: {
  projectId: ProjectId;
  owner: TaskOwner;
  enabled?: boolean;
  providedTasks?: readonly BackgroundTaskRecord[];
}) {
  const [tasks, setTasks] = useState<readonly BackgroundTaskRecord[]>(providedTasks ?? []);
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.listTasks(projectId, owner, { signal }),
    [projectId, owner],
  );
  const fetchOwner = enabled && providedTasks === undefined;
  const { data, error } = useQuery(load, refresh, fetchOwner);
  const projectState = useProjectState();
  const previousState = useRef(projectState);
  useEffect(() => {
    if (previousState.current === projectState) return;
    previousState.current = projectState;
    if (fetchOwner) setRefresh((value) => value + 1);
  }, [projectState, fetchOwner]);
  useEffect(() => {
    if (providedTasks) setTasks((current) => replaceTaskList(current, providedTasks));
    else if (data) setTasks((current) => replaceTaskList(current, data.tasks));
  }, [data, providedTasks]);
  const update = useCallback((task: BackgroundTaskRecord) => {
    setTasks((current) => updateTaskList(current, task));
  }, []);
  return { tasks, error, update };
}

export type TaskList = ReturnType<typeof useTaskList>;
