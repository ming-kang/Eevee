import type { AgentRef, BackgroundTaskId, OwnedTask, ProjectId } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { client } from "../lib/client.ts";
import type { Activity } from "./shared.ts";
import { taskStore } from "./tasks-store.ts";

export type { OwnedTask };

export function useTaskList(
  projectId: ProjectId,
  owner: AgentRef | undefined,
  { active = true, activeOnly }: Activity & { activeOnly?: boolean } = {},
) {
  const store = taskStore(projectId, owner);
  const subscribe = active && !activeOnly ? store.subscribeList : store.subscription(active);
  return {
    ...useSyncExternalStore(subscribe, store.getSnapshot),
    refresh: store.refresh,
    update: store.update,
  };
}

export async function lookupTask(
  projectId: ProjectId,
  owner: AgentRef | undefined,
  taskId: BackgroundTaskId,
  signal: AbortSignal,
): Promise<OwnedTask> {
  const { task } = await client.lookupTask(projectId, owner, taskId, signal);
  return task;
}
